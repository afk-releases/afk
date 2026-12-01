import { describe, expect, it, vi } from "vitest";
import { getAmendment, pendingAmendmentFor } from "@/lib/store/bound/amendments";
import { createDoc, getDoc, setDocAccepted, signedDocFor } from "@/lib/store/bound/docs";
import { createProduct, getTodo, setProductRole } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { ARCHITECTURE_TITLE } from "@/lib/domain/sessions";
import { settlePendingAmendment } from "@/lib/amendments";
import { labelBreaks, lineLabelBreaches, lineLabelRefusal, lineLabelsWorsened, LINE_LABEL_WORDS } from "./line-labels";
import { ROLE_COPY } from "./role-copy";
import { architectTools } from "./tools/architect";
import { roleDocsTools } from "./tools/docs";
import type { ApprovePolicy } from "./session-channels";
import type { HarnessTool, TextTool } from "./harness-tool";

/**
 * An Architecture's line labels stay short (AFK-7268): a write that adds a
 * line whose label breaks the rule, or changes a label to one, is refused
 * on every route that writes the document, and a line already accepted
 * passes until a write changes its label.
 */

const WORDY = "carries every request the door lets through with its session cookie";

/** Two views, `door` drawn to `server` twice on Containers, the first line's label already wordy, as an accepted line can be. */
const VIEWS = [
  "## Context",
  "```mermaid",
  "C4Context",
  '  Person(staff, "Staff")',
  '  System(shop, "Shop", "Sells things, its description long enough to run well past any ceiling a line label has")',
  '  Rel(staff, shop, "orders on")',
  "```",
  "",
  "## Containers",
  "```mermaid",
  "C4Container",
  '  Container(door, "Door", "Envoy", "the way in")',
  '  Container(server, "Server", "Node.js", "the app")',
  '  ContainerDb(db, "Store", "Postgres", "the rows")',
  `  Rel(door, server, "${WORDY}")`,
  '  Rel(door, server, "health checks")',
  '  Rel(server, db, "fetches stores")',
  "```",
  "| Alias | Name | What it is | Edge |",
  "|---|---|---|---|",
  "| staff | Staff | Who runs the shop | — |",
  "| shop | Shop | The product | — |",
  "| door | Door | The way in | — |",
  "| server | Server | The app | — |",
  "| db | Store | The rows | time; seam: the Store interface; tests: in the image |",
  "",
].join("\n");

const SHORT = '  Rel(server, db, "fetches stores")';

/** Each breach, as a line added after the short one, and what its refusal names. */
const BREACHES: { name: string; label: string; reads: RegExp }[] = [
  { name: "nine words", label: "reads every order and every refund it ever made", reads: /9 words/ },
  { name: "a colon", label: "orders: read and written", reads: /a colon or semicolon/ },
  { name: "a semicolon", label: "orders; refunds", reads: /a colon or semicolon/ },
  { name: "a ref", label: "the rows AFK-12 builds", reads: /a ref, a digit/ },
  { name: "a hostname", label: "calls api.stripe.com", reads: /a hostname/ },
  { name: "a cluster hostname", label: "reaches afk-pg.afk.svc", reads: /a hostname/ },
  { name: "a selector", label: "pods with app=server", reads: /a key=value selector/ },
  { name: "a digit", label: "backs up every 2h", reads: /a digit/ },
];

const added = (label: string) => `${SHORT}\n  Rel(server, db, "${label}")`;

describe("a line label's breaks", () => {
  it("passes a short plain phrase, dotted words and technology names included", () => {
    for (const label of ["orders on", "speaks JSON-RPC to Node.js", "builds with next.js", "health checks, e.g. readiness", "reads and writes"]) {
      expect(labelBreaks(label), label).toEqual([]);
    }
    expect(labelBreaks(Array.from({ length: LINE_LABEL_WORDS }, () => "word").join(" "))).toEqual([]);
  });

  it("names each break the rule lists", () => {
    expect(labelBreaks(Array.from({ length: LINE_LABEL_WORDS + 1 }, () => "word").join(" "))).toEqual(["9 words"]);
    expect(labelBreaks("orders: read")).toEqual(["a colon or semicolon"]);
    expect(labelBreaks("syncs AFK-7009")).toEqual(["a ref", "a digit"]);
    expect(labelBreaks("calls api.stripe.com")).toEqual(["a hostname"]);
    expect(labelBreaks("calls stripe.com")).toEqual(["a hostname"]);
    expect(labelBreaks("pods with app=server")).toEqual(["a key=value selector"]);
    expect(labelBreaks("listens on 443")).toEqual(["a digit"]);
    expect(labelBreaks("stores in S3")).toEqual(["a digit"]);
  });

  it("lists every breaching line of a document by view, aliases and label", () => {
    expect(lineLabelBreaches(VIEWS)).toEqual([{ view: "containers", from: "door", to: "server", label: WORDY, breaks: ["11 words"] }]);
  });

  it("reads neither a line's technology argument nor an element's description", () => {
    const long = VIEWS.replace(SHORT, '  Rel(server, db, "fetches stores", "Postgres 18 over TCP 5432 at afk-pg.afk.svc: key=value; AFK-12")');
    expect(lineLabelsWorsened(VIEWS, long)).toEqual([]);
    expect(lineLabelBreaches(VIEWS).some((b) => b.from === "shop")).toBe(false);
  });
});

describe("which lines a write is held to", () => {
  it("passes an accepted wordy line a write leaves alone, and refuses one whose label it changes to another breaching one", () => {
    expect(lineLabelRefusal(VIEWS, VIEWS.replace("fetches stores", "fetches and stores"))).toBeNull();
    const refusal = lineLabelRefusal(VIEWS, VIEWS.replace(WORDY, `${WORDY} too`));
    expect(refusal).toMatch(/Containers `door` to `server`, "carries every .* cookie too" \(12 words\)/);
    expect(refusal).toMatch(/at most 8 words/);
    expect(refusal).toMatch(/the element's row of the table/);
    expect(refusal).toMatch(/nothing was written/);
    // Trimmed to the rule, the change passes.
    expect(lineLabelRefusal(VIEWS, VIEWS.replace(WORDY, "requests"))).toBeNull();
  });

  it("checks a line added beside an accepted wordy one on the same pair on its own", () => {
    const beside = VIEWS.replace('  Rel(door, server, "health checks")', `  Rel(door, server, "health checks")\n  Rel(door, server, "${WORDY} again")`);
    expect(lineLabelsWorsened(VIEWS, beside).map((b) => b.label)).toEqual([`${WORDY} again`]);
  });

  it("checks the accepted wordy line copied into another view on its own", () => {
    const copied = VIEWS.replace('  Rel(staff, shop, "orders on")', `  Rel(staff, shop, "orders on")\n  Rel(door, server, "${WORDY}")`);
    expect(lineLabelsWorsened(VIEWS, copied)).toEqual([{ view: "context", from: "door", to: "server", label: WORDY, breaks: ["11 words"] }]);
  });

  it("holds a first draft whole", () => {
    expect(lineLabelRefusal(null, VIEWS)).toMatch(/Containers `door` to `server`/);
    expect(lineLabelRefusal(null, VIEWS.replace(WORDY, "requests"))).toBeNull();
  });
});

describe("every write to an Architecture keeps its line labels short (AFK-7268)", () => {
  it("file_trust refuses each breach, filing nothing, and files a short label", async () => {
    const { tools } = await board();
    for (const b of BREACHES) {
      await expect(call(tools, "file_trust", { title: b.name, body: "why", old_string: SHORT, new_string: added(b.label) }), b.name).rejects.toThrow(b.reads);
    }
    expect(await call(tools, "file_trust", { title: "Refunds", body: "why", old_string: SHORT, new_string: added("refunds") })).toMatch(/"ref"/);
  });

  it("draft_amendment refuses each breach on a change", async () => {
    const { tools } = await board();
    const filed = JSON.parse(await call(tools, "file_trust", { title: "Refunds", body: "why", old_string: SHORT, new_string: added("refunds") }));
    for (const b of BREACHES) {
      await expect(call(tools, "draft_amendment", { trust: filed.ref, old_string: SHORT, new_string: added(b.label) }), b.name).rejects.toThrow(b.reads);
    }
  });

  it("refuses a breaching first draft at create_doc and at its redraft, and files one that keeps the rule", async () => {
    const product = await createProduct(`Line labels first ${Math.random().toString(36).slice(2)}`);
    const architect = await createSession("product", product.id, "Architect", "architect");
    const docs = roleDocsTools({ productId: product.id, roleJob: "architect" }, architect.id, vi.fn<ApprovePolicy>(async () => ({ approved: true })));
    const tools = architectTools(product.id, architect.id);
    await expect(call(docs, "create_doc", { title: ARCHITECTURE_TITLE, content: VIEWS })).rejects.toThrow(/Containers `door` to `server`/);
    const clean = VIEWS.replace(WORDY, "requests");
    const filed = JSON.parse(await call(docs, "create_doc", { title: ARCHITECTURE_TITLE, content: clean }));
    expect(filed).toMatchObject({ written: false, firstDraft: expect.any(String) });
    for (const b of BREACHES) {
      await expect(call(tools, "draft_amendment", { trust: filed.firstDraft, content: clean.replace(SHORT, added(b.label)) }), b.name).rejects.toThrow(b.reads);
    }
    expect(await settlePendingAmendment(filed.amendment, "accepted", null, null)).toMatchObject({ outcome: "accepted" });
    expect((await getDoc((await signedDocFor(product.id, "architect"))!.id))!.content).toBe(clean);
  });

  it("settles unwritten an amendment drafted before the document moved, once it would leave a label past the ceiling (AFK-10265)", async () => {
    const { architecture, tools } = await board();
    // Each adds words to the same short label; together they pass the ceiling.
    const a = JSON.parse(await call(tools, "file_trust", { title: "A", body: "why", old_string: '"fetches', new_string: '"fetches orders refunds and returns and' }));
    const b = JSON.parse(await call(tools, "file_trust", { title: "B", body: "why", old_string: 'stores")', new_string: 'stores and stock levels")' }));
    const pendingA = (await pendingAmendmentFor((await getTodo(a.ref))!.id))!;
    const pendingB = (await pendingAmendmentFor((await getTodo(b.ref))!.id))!;
    expect(await settlePendingAmendment(pendingB.id, "accepted", null, null)).toMatchObject({ outcome: "accepted" });
    // B's Accept settles A at once, judged by the same shape rule, so A's own Accept finds nothing waiting.
    expect(await getAmendment(pendingA.id)).toMatchObject({ outcome: "refused", answeredBy: null });
    expect(await settlePendingAmendment(pendingA.id, "accepted", null, null)).toBeNull();
    expect((await getAmendment(pendingA.id))!.note).toMatch(/"fetches orders refunds and returns and stores and stock levels" \(10 words\)/);
    expect((await getDoc(architecture.id))!.content).toBe(VIEWS.replace("fetches stores", "fetches stores and stock levels"));
  });

  it("refuses a breaching edit_doc or update_doc before any card is raised, and parks one that keeps the rule", async () => {
    const { architecture, docs, approve } = await board();
    for (const b of BREACHES) {
      await expect(call(docs, "edit_doc", { doc_id: architecture.id, old_string: SHORT, new_string: added(b.label) }), b.name).rejects.toThrow(b.reads);
      await expect(call(docs, "update_doc", { doc_id: architecture.id, content: VIEWS.replace(SHORT, added(b.label)) }), b.name).rejects.toThrow(b.reads);
    }
    expect(approve).not.toHaveBeenCalled();
    expect((await getDoc(architecture.id))!.content).toBe(VIEWS);
    await call(docs, "edit_doc", { doc_id: architecture.id, old_string: SHORT, new_string: added("refunds") });
    expect(approve).toHaveBeenCalledTimes(1);
    expect((await getDoc(architecture.id))!.content).toBe(VIEWS.replace(SHORT, added("refunds")));
  });

  it("check_views lists each breaching line of a draft and of the document", async () => {
    const { tools } = await board();
    const whole = JSON.parse(await call(tools, "check_views", {}));
    expect(whole.lineLabels).toEqual([{ view: "containers", from: "door", to: "server", label: WORDY, breaks: ["11 words"] }]);
    const draft = JSON.parse(await call(tools, "check_views", { content: VIEWS.replace(SHORT, added("calls api.stripe.com")) }));
    expect(draft.lineLabels.map((l: { label: string }) => l.label)).toEqual([WORDY, "calls api.stripe.com"]);
    expect(JSON.parse(await call(tools, "check_views", { content: VIEWS.replace(WORDY, "requests") })).lineLabels).toBeUndefined();
  });

  it("holds no other signed document to the rule", async () => {
    const product = await createProduct(`Line labels register ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "tech_lead", true);
    const lead = await createSession("product", product.id, "Codebase pass", "tech_lead");
    const approve = vi.fn<ApprovePolicy>(async () => ({ approved: true }));
    const docs = roleDocsTools({ productId: product.id, roleJob: "tech_lead" }, lead.id, approve);
    const standard = await createDoc({ productId: product.id, roleJob: "tech_lead" }, "Verification standard", "1. Rule.");
    await setDocAccepted(standard.id, true);
    await call(docs, "edit_doc", { doc_id: standard.id, old_string: "1. Rule.", new_string: `1. Rule.\n\`\`\`mermaid\nC4Container\n  Rel(a, b, "${WORDY} on 443")\n\`\`\`` });
    expect((await getDoc(standard.id))!.content).toContain("on 443");
  });
});

describe("the architect's brief", () => {
  const brief = ROLE_COPY.architect.docShape!;

  it("names the gate on line labels, stating no number", () => {
    const sentence = brief.slice(brief.indexOf("A line's label is a short phrase"), brief.indexOf("the detail goes in the element's row.") + 37);
    expect(sentence).toContain("a write that adds or changes a long label, or one with a colon, a semicolon, a ref, a hostname, a selector or a digit, is refused");
    expect(sentence).not.toMatch(/\d/);
  });
});

async function call(tools: HarnessTool[], name: string, args: object): Promise<string> {
  return (await (tools.find((t) => t.name === name) as TextTool).run(args as never)) as string;
}

/** A product with the architect on and an accepted Architecture of VIEWS. */
async function board() {
  const product = await createProduct(`Line labels ${Math.random().toString(36).slice(2)}`);
  await setProductRole(product.id, "architect", true);
  const architect = await createSession("product", product.id, "Architect", "architect");
  const architecture = await createDoc({ productId: product.id, roleJob: "architect" }, ARCHITECTURE_TITLE, VIEWS);
  await setDocAccepted(architecture.id, true);
  const tools = architectTools(product.id, architect.id);
  const approve = vi.fn<ApprovePolicy>(async () => ({ approved: true }));
  const docs = roleDocsTools({ productId: product.id, roleJob: "architect" }, architect.id, approve);
  return { product, architect, architecture, tools, docs, approve };
}
