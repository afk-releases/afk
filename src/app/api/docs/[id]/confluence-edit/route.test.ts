import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * An edit someone made in Confluence, brought back to its artefact
 * (AFK-14492, the Security standard's *Routes*, an artefact's publishing),
 * against the test adapter playing Confluence: a publish, an edit by
 * another account, a later publish refused with the page read back, a
 * person's Take it in or Turn it down, and a version sent for review that
 * then publishes over the page. Each refusal is held.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-confluence-edit-"));
});

vi.mock("@/lib/shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const scan = vi.hoisted(() => ({ found: false }));
vi.mock("@/lib/lander", () => ({
  secretsOfText: async () =>
    scan.found ? { state: "failed", output: "", exitCode: 3, gitleaks: true } : { state: "passed", output: "" },
}));
vi.mock("@/lib/public-guard", async (orig) => ({ ...(await orig<typeof import("@/lib/public-guard")>()), gitleaksFound: (o: { exitCode?: number }) => o.exitCode === 3 }));
// A cell to scan in: the suite's board is a dev server's, which has none.
vi.mock("@/lib/check-place", () => ({ placeFor: () => ({ where: "cell" }) }));

const { createClient } = await import("@/lib/store/bound/clients");
const { createProduct, createProductRepo, getProduct } = await import("@/lib/store/bound/products");
const { createDoc, getDoc, updateDoc } = await import("@/lib/store/bound/docs");
const { getDocVersion, latestDocVersion } = await import("@/lib/store/bound/doc-versions");
const { sendForReview } = await import("@/lib/store/bound/artefact-reviews");
const { artefactPageOf, confluenceEditOf } = await import("@/lib/store/bound/artefact-publishes");
const { connectClient, useForPublishing } = await import("@/lib/connections/connect");
const { playWikiEdit, publishedPage, resetTestConnections } = await import("@/lib/connections/test-adapter");
const { reviewFences } = await import("@/lib/artefact-review");
const { PAGE_READ_MAX } = await import("@/lib/artefact-edit");
const { lineRuns } = await import("@/lib/doc-delta");
const { forgetScans } = await import("@/lib/artefact-secrets");
const { PERSON_HEADER } = await import("@/lib/sign-in");
const { SIGHT_HEADER } = await import("@/lib/access");
const { signInPerson } = await import("@/lib/store/bound/people");
const publish = await import("../publish/route");
const { frameSend } = await import("@/lib/review-send");
const { GET, POST } = await import("./route");

// The Admin who publishes, and a Member who decides, as the proxy names people signed in.
const jo = await signInPerson({ issuer: "test", subject: `jo-${Math.random()}`, name: "Jo Bloggs" });
const sam = await signInPerson({ issuer: "test", subject: `sam-${Math.random()}`, name: "Sam Hill" });

const tag = () => Math.random().toString(36).slice(2, 8);
const SITE = "acme.atlassian.net";
const ARCH = { space: "ARCH", parent: "123456" };
const FLOW = "flowchart LR\n  a --> b";
const BODY = `## Context\n\nPlain words.\n\n\`\`\`mermaid\n${FLOW}\n\`\`\`\n\n## Later\n\nOne queue.\n`;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

const admin: Record<string, string> = { [PERSON_HEADER]: `person:${jo.id}` };
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const json = (body: Record<string, unknown>, headers: Record<string, string>) => ({ method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const said = async (res: Response) => ({ status: res.status, body: (await res.json()) as Record<string, unknown> });

/** A press made again while the scan reads the version, as the dialog and the row ask again. */
async function again(make: () => Promise<Response>) {
  let res = await make();
  for (let i = 0; res.status === 202 && i < 20; i++) {
    await new Promise((done) => setImmediate(done));
    res = await make();
  }
  return res;
}

/** A Publish press as the dialog frames it, carrying no pictures: each version here was sent for review, which kept its own. */
const pressOf = (version: number) => ({ method: "POST", headers: { "content-type": "application/octet-stream", ...admin }, body: frameSend({ version, ...ARCH, diagrams: [] }, []) as BodyInit });
const published = (id: string, version: number) => again(() => publish.POST(new Request(`http://x/api/docs/${id}/publish`, pressOf(version)), params(id)));
const row = async (id: string) => (await publish.GET(new Request(`http://x/api/docs/${id}/publish`, { headers: admin }), params(id))).json();
const shown = async (id: string) => (await GET(new Request(`http://x/api/docs/${id}/confluence-edit`, { headers: admin }), params(id))).json();
const decide = (id: string, body: Record<string, unknown>, headers: Record<string, string>) =>
  again(() => POST(new Request(`http://x/api/docs/${id}/confluence-edit`, json(body, headers)), params(id)));

/** A Member of `productId`, as the proxy names a person and the sight header their role. */
const memberOf = (productId: string, role = "member") => ({ [PERSON_HEADER]: `person:${sam.id}`, [SIGHT_HEADER]: JSON.stringify({ all: null, clients: {}, products: { [productId]: role } }) });

/** Version `version` sent for review, with its diagram, as the review route writes it. */
const sendIt = (id: string, version: number, content: string) =>
  sendForReview({ documentId: id, version, how: "link", lastsMs: 86_400_000, diagrams: reviewFences(content).map((f) => ({ hash: f.hash, bytes: PNG })), by: { id: "jo", name: "Jo Bloggs" } });

/**
 * A managed product publishing through its client's Confluence, with an
 * artefact at ARCH published as version 1, someone's edit of its page in
 * Confluence, and version 2 sent for review, whose Publish that edit
 * refuses.
 */
async function anEditedWorld({ edit = (b: string) => b.replace("Plain words.", "Plain words, and a reviewer's sentence."), second = BODY.replace("One queue.", "One queue, retried."), pageBody }: { edit?: (b: string) => string; second?: string; pageBody?: string } = {}) {
  const client = await createClient(`Acme ${tag()}`);
  const credential = { value: "service: afk-acme\npage: ARCH | 123456 | Solution designs | - | Designs live here." };
  const wiki = await connectClient(client.id, { tool: "confluence", reach: SITE, credential, lapsesAt: "2027-02-03" }, { personId: null });
  const product = (await getProduct((await createProduct(`Shop ${tag()}`, { clientId: client.id })).id))!;
  await createProductRepo(product.id, "app");
  await useForPublishing(product, wiki.id);
  const doc = await createDoc({ productId: product.id, artefact: true }, `High-level design ${tag()}`, BODY, "", null, { confluence: JSON.stringify(ARCH) });
  await sendIt(doc.id, 1, BODY);
  expect((await published(doc.id, 1)).status).toBe(201);
  const { pageId } = (await artefactPageOf(doc.id))!;
  playWikiEdit("confluence", SITE, pageId, { by: "Priya Shah", at: "2026-12-20T14:05:00.000Z", body: pageBody ?? edit });
  await updateDoc(doc.id, { content: second });
  await sendIt(doc.id, 2, second);
  const refused = await said(await published(doc.id, 2));
  expect(refused).toMatchObject({ status: 422, body: { error: expect.stringMatching(/^Priya Shah edited the page in Confluence on 20 Dec 2026 at 14:05 UTC, after afk published version 1/) } });
  return { product, doc, pageId };
}

beforeEach(() => {
  forgetScans();
  scan.found = false;
});
afterEach(() => resetTestConnections());

describe("an edit made in Confluence, brought back to its artefact (AFK-14492)", () => {
  it("reads the page back, a person takes it in, and the take publishes over the page holding both", async () => {
    const { product, doc } = await anEditedWorld();
    // The refusal read the page back, beside the version afk published.
    expect(await confluenceEditOf(doc.id)).toMatchObject({ pageVersion: 3, by: "Priya Shah", at: "2026-12-20T14:05:00.000Z", base: 1, decision: null, body: expect.stringContaining("a reviewer's sentence") });
    expect((await row(doc.id)).edit).toEqual({ pageVersion: 3, by: "Priya Shah", at: "2026-12-20T14:05:00.000Z", read: true, decision: null });
    const { edit } = await shown(doc.id);
    const hunks = edit.parts.filter((p: { kind: string }) => p.kind === "hunk") as { lines: { kind: string; text: string }[] }[];
    const changed = hunks.flatMap((p) => p.lines.filter((l) => l.kind !== "same").map((l) => [l.kind, l.text]));
    expect(changed).toEqual([
      ["del", "Plain words."],
      ["add", "Plain words, and a reviewer's sentence."],
    ]);
    // Undecided, Publish stays refused.
    expect((await published(doc.id, 2)).status).toBe(422);

    expect(await said(await decide(doc.id, { pageVersion: 3, decision: "take" }, memberOf(product.id)))).toMatchObject({
      status: 201,
      body: { edit: { decision: { kind: "taken", by: "Sam Hill", version: 3 } } },
    });
    const taken = (await getDoc(doc.id))!.content;
    const holds = (text: string) => ({ edit: text.includes("a reviewer's sentence"), newest: text.includes("One queue, retried."), diagram: text.includes(`\`\`\`mermaid\n${FLOW}\n\`\`\``) });
    expect(holds(taken)).toEqual({ edit: true, newest: true, diagram: true });
    expect(await latestDocVersion(doc.id)).toMatchObject({ version: 3, personName: "Sam Hill" });

    // Version 3, the take, is the newest at once, sent or not (AFK-14935), so version 2, which doesn't hold the edit, never writes over it.
    expect((await row(doc.id)).target).toMatchObject({ version: 3 });
    expect(await said(await published(doc.id, 2))).toMatchObject({ status: 409, body: { error: expect.stringMatching(/^version 3 is the newest version, not version 2/) } });
    expect(await confluenceEditOf(doc.id)).toMatchObject({ pageVersion: 3, decision: { kind: "taken", version: 3 } });
    await sendIt(doc.id, 3, taken);
    expect((await published(doc.id, 3)).status).toBe(201);
    const page = publishedPage("confluence", SITE, "90001")!;
    expect({ ...holds(page.body), diagram: true, page: await artefactPageOf(doc.id) }).toMatchObject({ edit: true, newest: true, page: { documentVersion: 3, pageVersion: 4 } });
    // Published since the edit, the row no longer shows it.
    expect((await row(doc.id)).edit).toBeNull();
  });

  it("reads a diagram Confluence's editor lost as no change, beside the person's line, and takes it in as afk's own (AFK-14755)", async () => {
    const lost = (b: string) => b.replace(/ri:filename="[^"]+"/, 'ri:filename="UNKNOWN_ATTACHMENT"').replace("</ac:image></p>", "</ac:image></p><p>A reviewer's line.</p>");
    const { product, doc } = await anEditedWorld({ edit: lost });
    const hunks = (await shown(doc.id)).edit.parts.filter((p: { kind: string }) => p.kind === "hunk") as { lines: { kind: string; text: string }[] }[];
    expect(hunks.flatMap((p) => p.lines.filter((l) => l.kind !== "same" && l.text !== "").map((l) => [l.kind, l.text]))).toEqual([["add", "A reviewer's line."]]);
    expect((await decide(doc.id, { pageVersion: 3, decision: "take" }, memberOf(product.id))).status).toBe(201);
    const taken = (await getDoc(doc.id))!.content;
    expect({ line: taken.includes("A reviewer's line."), diagram: taken.includes(`\`\`\`mermaid\n${FLOW}\n\`\`\``), lost: taken.includes("UNKNOWN_ATTACHMENT") }).toEqual({ line: true, diagram: true, lost: false });
  });

  it("writes the take as the newest version's own markdown, but for the line the person edited (AFK-14651)", async () => {
    const second = `${BODY}\nSee [the runbook](./runbook.md) for _who_ is paged.\n\n* Order service\n* Notifier\n`;
    const { product, doc } = await anEditedWorld({ second });
    expect((await decide(doc.id, { pageVersion: 3, decision: "take" }, memberOf(product.id))).status).toBe(201);
    const runs = lineRuns((await getDocVersion(doc.id, 2))!.content, (await getDocVersion(doc.id, 3))!.content);
    expect(runs.filter((r) => r.kind === "change")).toEqual([{ kind: "change", removed: ["Plain words.\n"], added: ["Plain words, and a reviewer's sentence.\n"] }]);
  });

  it("turned down, lets the version sent for review publish over the page, and the dialog's view names who decided", async () => {
    const { product, doc } = await anEditedWorld();
    expect((await decide(doc.id, { pageVersion: 3, decision: "turn_down" }, memberOf(product.id))).status).toBe(201);
    expect((await row(doc.id)).edit).toMatchObject({ pageVersion: 3, by: "Priya Shah", decision: { kind: "turned_down", by: "Sam Hill", version: null } });
    expect(await latestDocVersion(doc.id)).toMatchObject({ version: 2 });
    expect((await published(doc.id, 2)).status).toBe(201);
    const { body } = publishedPage("confluence", SITE, "90001")!;
    expect({ edit: body.includes("reviewer"), newest: body.includes("One queue, retried.") }).toEqual({ edit: false, newest: true });
  });

  it("refuses a publish over a page edited again after the decision, reading the new edit back", async () => {
    const { product, doc } = await anEditedWorld();
    expect((await decide(doc.id, { pageVersion: 3, decision: "turn_down" }, memberOf(product.id))).status).toBe(201);
    playWikiEdit("confluence", SITE, "90001", { by: "Ravi Nair", at: "2026-12-21T09:00:00.000Z", body: (b) => b.replace("One queue.", "One queue, by Ravi.") });
    expect(await said(await published(doc.id, 2))).toMatchObject({ status: 422, body: { error: expect.stringMatching(/^Ravi Nair edited the page/) } });
    expect(await confluenceEditOf(doc.id)).toMatchObject({ pageVersion: 4, by: "Ravi Nair", decision: null });
    expect(publishedPage("confluence", SITE, "90001")).toMatchObject({ version: 4, by: "Ravi Nair" });
  });

  it("refuses every machine and session, and a Viewer, deciding nothing", async () => {
    const { product, doc } = await anEditedWorld();
    for (const who of ["runner:abc", "driver:somehost", "mac:m1", "cell:c1"]) {
      expect([who, await said(await decide(doc.id, { pageVersion: 3, decision: "turn_down" }, { [PERSON_HEADER]: who }))]).toEqual([
        who,
        { status: 403, body: { error: expect.stringMatching(/a person's press alone, never a session's, a driver's or a machine's/) } },
      ]);
    }
    expect((await decide(doc.id, { pageVersion: 3, decision: "take" }, {})).status).toBe(403);
    expect(await said(await decide(doc.id, { pageVersion: 3, decision: "take" }, memberOf(product.id, "viewer")))).toEqual({
      status: 403,
      body: { error: "Only a Member or an Admin of the product decides an edit made in Confluence" },
    });
    expect((await confluenceEditOf(doc.id))!.decision).toBeNull();
    expect(await latestDocVersion(doc.id)).toMatchObject({ version: 2 });
  });

  it("refuses a press naming a page version the page has moved on from, and a second decision", async () => {
    const { product, doc } = await anEditedWorld();
    expect(await said(await decide(doc.id, { pageVersion: 1, decision: "take" }, memberOf(product.id)))).toMatchObject({ status: 409, body: { error: expect.stringMatching(/moved on to Confluence's version 3/) } });
    expect((await decide(doc.id, { pageVersion: 3, decision: "turn_down" }, memberOf(product.id))).status).toBe(201);
    expect(await said(await decide(doc.id, { pageVersion: 3, decision: "take" }, admin))).toMatchObject({ status: 409, body: { error: expect.stringMatching(/was decided already, by Sam Hill/) } });
  });

  it("refuses a take where the edit and the newest version changed the same line, naming it, and leaves the edit undecided", async () => {
    const { product, doc } = await anEditedWorld({ edit: (b) => b.replace("One queue.", "One queue, said Priya.") });
    expect(await said(await decide(doc.id, { pageVersion: 3, decision: "take" }, memberOf(product.id)))).toMatchObject({
      status: 409,
      body: { error: expect.stringMatching(/^Priya Shah's edit of 20 Dec 2026 at 14:05 UTC and version 2 both change line \d+ \("One queue\."\) of version 1, so nothing was taken in/) },
    });
    expect((await confluenceEditOf(doc.id))!.decision).toBeNull();
    expect(await latestDocVersion(doc.id)).toMatchObject({ version: 2 });
  });

  it("refuses a take the artefact's write check or the secret scan refuses, writing nothing", async () => {
    const refs = await anEditedWorld({ edit: (b) => b.replace("Plain words.", "Plain words, as doc:0a1b2c3d-0000-4000-8000-000000000000 says.") });
    expect(await said(await decide(refs.doc.id, { pageVersion: 3, decision: "take" }, memberOf(refs.product.id)))).toMatchObject({
      status: 422,
      body: { error: expect.stringMatching(/^taken in, the artefact would hold what a reader outside afk can't follow: line \d+: doc:0a1b2c3d/) },
    });
    const secret = await anEditedWorld();
    scan.found = true;
    expect(await said(await decide(secret.doc.id, { pageVersion: 3, decision: "take" }, memberOf(secret.product.id)))).toMatchObject({
      status: 422,
      body: { error: expect.stringMatching(/^gitleaks found a secret in .*, so nothing was taken in\.$/) },
    });
    for (const w of [refs, secret]) {
      expect((await confluenceEditOf(w.doc.id))!.decision).toBeNull();
      expect(await latestDocVersion(w.doc.id)).toMatchObject({ version: 2 });
    }
  });

  it("keeps an edit it couldn't read back, past the read's cap: Take it in is refused, and Turn it down stands", async () => {
    const { product, doc } = await anEditedWorld({ pageBody: `<p>${"x".repeat(PAGE_READ_MAX)}</p>` });
    expect({ edit: await confluenceEditOf(doc.id), row: (await row(doc.id)).edit }).toMatchObject({ edit: { pageVersion: 3, by: "Priya Shah", body: null }, row: { read: false } });
    expect(await said(await decide(doc.id, { pageVersion: 3, decision: "take" }, memberOf(product.id)))).toMatchObject({ status: 422, body: { error: expect.stringMatching(/couldn't read the page back/) } });
    expect((await decide(doc.id, { pageVersion: 3, decision: "turn_down" }, memberOf(product.id))).status).toBe(201);
    expect((await published(doc.id, 2)).status).toBe(201);
  });

  it("refuses a take where the artefact moved on while it merged, putting the decision back", async () => {
    const { product, doc } = await anEditedWorld();
    const v2 = (await getDocVersion(doc.id, 2))!.content;
    const moved = vi.spyOn(await import("@/lib/store/bound/docs"), "updateDoc").mockResolvedValueOnce(null);
    expect(await said(await decide(doc.id, { pageVersion: 3, decision: "take" }, memberOf(product.id)))).toMatchObject({ status: 409, body: { error: expect.stringMatching(/moved on past version 2, or couldn't be written/) } });
    moved.mockRestore();
    expect((await confluenceEditOf(doc.id))!.decision).toBeNull();
    expect((await getDoc(doc.id))!.content).toBe(v2);
    // The decision was put back, so the next press takes it in.
    expect((await decide(doc.id, { pageVersion: 3, decision: "take" }, memberOf(product.id))).status).toBe(201);
  });
});
