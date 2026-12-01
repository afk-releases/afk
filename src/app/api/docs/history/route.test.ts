import { describe, expect, it } from "vitest";
import { createDoc, moveDoc, setDocAccepted, updateDoc } from "@/lib/store/bound/docs";
import { createProduct } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import type { DocHistoryPage, DocVersionView } from "@/lib/domain/documents";
import { SIGHT_HEADER } from "@/lib/access";
import { PERSON_HEADER } from "@/lib/sign-in";
import { forgetRules } from "@/lib/redaction-rules";
import { forgetReads } from "@/lib/read-memo";
import { countStatements } from "@/lib/store/connection";
import { GET as history } from "./route";
import { GET as version } from "../version/route";

/** A person who holds one role, on one product. */
const viewerOf = (productId: string) => ({
  [SIGHT_HEADER]: JSON.stringify({ all: null, clients: {}, products: { [productId]: "viewer" } }),
  [PERSON_HEADER]: "person:pat",
});

async function list(query: string, headers: Record<string, string> = {}): Promise<DocHistoryPage> {
  const res = await history(new Request(`http://x/api/docs/history?${query}`, { headers }));
  expect(res.status).toBe(200);
  return res.json();
}

async function one(query: string, headers: Record<string, string> = {}): Promise<DocVersionView> {
  const res = await version(new Request(`http://x/api/docs/version?${query}`, { headers }));
  expect(res.status).toBe(200);
  return res.json();
}

const name = () => `History ${Math.random().toString(36).slice(2)}`;

async function aDo(productId: string) {
  const todo = await createTodo(productId, "work", BY_HUMAN);
  return createSession("todo", todo.id, "Do", "do");
}

/** A document's History on screen (AFK-1974), read through AFK-1969's versions. */
describe("GET /api/docs/history", () => {
  it("lists versions newest first, each with its kind, its writer and what it put in and took out", async () => {
    const product = await createProduct(name());
    const session = await aDo(product.id);
    const doc = await createDoc({ productId: product.id }, "Notes", "one\n", "", session.id);
    await updateDoc(doc.id, { content: "one\ntwo\n" }, session.id);
    const page = await list(`id=${doc.id}`);
    expect(page.count).toBe(2);
    expect(page.next).toBeNull();
    expect(page.versions.map((v) => [v.version, v.kind, v.added, v.removed])).toEqual([
      [2, "edit", 4, 0],
      [1, "create", 4, 0],
    ]);
    expect(page.versions[0].writtenBy).toMatchObject({ sessionId: session.id, title: "Do" });
  });

  it("pages 20 at a time, `next` the version to ask before", async () => {
    const product = await createProduct(name());
    const doc = await createDoc({ productId: product.id }, "Long", "0\n");
    for (let i = 1; i <= 21; i++) await updateDoc(doc.id, { content: `${i}\n` });
    const first = await list(`id=${doc.id}`);
    expect(first.versions).toHaveLength(20);
    expect(first.next).toBe(3);
    const earlier = await list(`id=${doc.id}&before=3`);
    expect(earlier.versions.map((v) => v.version)).toEqual([2, 1]);
    expect(earlier.next).toBeNull();
  });

  it("names who accepted a signed version", async () => {
    const product = await createProduct(name());
    const doc = await createDoc({ productId: product.id }, "Policy", "rules\n");
    await setDocAccepted(doc.id, true, { id: "person:pat", name: "Pat Example" });
    const [accepted] = (await list(`id=${doc.id}`)).versions;
    expect(accepted).toMatchObject({ kind: "accept", acceptedBy: { id: "person:pat", name: "Pat Example" } });
  });

  it("leaves out a version written where the reader holds no role, and says a writer they can't see without naming it", async () => {
    const there = await createProduct(name());
    const here = await createProduct(name());
    const elsewhere = await aDo(there.id);
    const doc = await createDoc({ productId: there.id }, "Moving", "first\n", "", elsewhere.id);
    await moveDoc(doc.id, { productId: here.id }, undefined, elsewhere.id);
    const all = await list(`id=${doc.id}`);
    expect(all.versions.map((v) => v.version)).toEqual([2, 1]);
    const page = await list(`id=${doc.id}`, viewerOf(here.id));
    expect(page.versions.map((v) => v.version)).toEqual([2]);
    expect(page.versions[0].writtenBy).toMatchObject({ hidden: true, title: "" });
    expect(JSON.stringify(page)).not.toContain(there.id);
    expect(JSON.stringify(page)).not.toContain(elsewhere.id);
  });

  it("answers the same read again from its memo, with no statement, and cut per reader still", async () => {
    forgetReads();
    const there = await createProduct(name());
    const here = await createProduct(name());
    const doc = await createDoc({ productId: there.id }, "Moving", "first\n");
    await moveDoc(doc.id, { productId: here.id });
    expect((await list(`id=${doc.id}`)).versions.map((v) => v.version)).toEqual([2, 1]);
    const { value, count } = await countStatements(() => list(`id=${doc.id}`, viewerOf(here.id)), { warm: true });
    expect(count).toBe(0);
    expect(value.versions.map((v) => v.version)).toEqual([2]);
  });

  it("is a 404 for a document that isn't there", async () => {
    const res = await history(new Request("http://x/api/docs/history?id=nope"));
    expect(res.status).toBe(404);
  });
});

describe("GET /api/docs/version", () => {
  it("diffs a version against the one before, or any earlier one, and reads one whole", async () => {
    const product = await createProduct(name());
    const doc = await createDoc({ productId: product.id }, "Notes", "a\n");
    await updateDoc(doc.id, { content: "a\nb\n" });
    await updateDoc(doc.id, { content: "a\nb\nc\n", title: "Renamed" });
    const latest = await one(`id=${doc.id}&version=3`);
    expect(latest.from?.version).toBe(2);
    expect(latest.titleWas).toBe("Notes");
    expect(latest.parts?.flatMap((p) => (p.kind === "hunk" ? p.lines.filter((l) => l.kind !== "same").map((l) => l.text) : []))).toEqual(["c"]);
    const wider = await one(`id=${doc.id}&version=3&from=1`);
    expect(wider.parts?.flatMap((p) => (p.kind === "hunk" ? p.lines.filter((l) => l.kind === "add").map((l) => l.text) : []))).toEqual(["b", "c"]);
    expect((await one(`id=${doc.id}&version=2&read`)).content).toBe("a\nb\n");
  });

  it("shows a secret written and then taken out as a transcript shows it", async () => {
    forgetRules();
    const product = await createProduct(name());
    // Built in two, so a secret scan of the tree reads no key in this file.
    const key = "AKIA" + "BOGUSBOGUSBOGUS7";
    const doc = await createDoc({ productId: product.id }, "Leaky", `The key is ${key}.\n`);
    await updateDoc(doc.id, { content: "The key is rotated.\n" });
    const read = await one(`id=${doc.id}&version=1&read`);
    expect(read.content).not.toContain(key);
    expect(read.content).toContain("[redacted: AWS access key");
    const diff = await one(`id=${doc.id}&version=2`);
    expect(JSON.stringify(diff)).not.toContain(key);
  });

  it("sends nothing of a version written where the reader holds no role", async () => {
    const there = await createProduct(name());
    const here = await createProduct(name());
    const doc = await createDoc({ productId: there.id }, "Moving", "secret plans\n");
    await moveDoc(doc.id, { productId: here.id });
    await updateDoc(doc.id, { content: "public plans\n" });
    expect(await one(`id=${doc.id}&version=1&read`, viewerOf(here.id))).toEqual({ hidden: true });
    expect(await one(`id=${doc.id}&version=3`, viewerOf(here.id))).toMatchObject({ version: { version: 3 }, from: { version: 2 } });
    expect(await one(`id=${doc.id}&version=3&from=1`, viewerOf(here.id))).toEqual({ hidden: true });
  });

  it("refuses a from that isn't before the version", async () => {
    const product = await createProduct(name());
    const doc = await createDoc({ productId: product.id }, "Notes", "a\n");
    const res = await version(new Request(`http://x/api/docs/version?id=${doc.id}&version=1&from=1`));
    expect(res.status).toBe(400);
  });
});
