import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Publishing an artefact's version to its client's Confluence (AFK-14487,
 * the Security standard's *Routes*, an artefact's publishing), against the
 * test adapter playing Confluence: a person's press alone, an Admin of the
 * product's; the artefact's newest version, sent for review or not
 * (AFK-14935), at the place it records, which the press must carry, with
 * its diagrams where afk holds none, held to a send's bounds and never
 * replacing a stored set; the scans again; the page and its diagrams under
 * the parent, recorded by the artefact; and a later version refused where
 * someone edited the page in Confluence since. Each refusal is held.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-artefact-publish-"));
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
const { createDoc, updateDoc } = await import("@/lib/store/bound/docs");
const { artefactDiagramHashes, getArtefactDiagram, sendForReview } = await import("@/lib/store/bound/artefact-reviews");
const { frameSend, MAX_DIAGRAM_BYTES, SEND_BODY_MAX } = await import("@/lib/review-send");
const { artefactPageOf, artefactPublishes, claimPublish } = await import("@/lib/store/bound/artefact-publishes");
const { connectClient, useForPublishing } = await import("@/lib/connections/connect");
const { readConnectionCredential, writeConnectionCredential } = await import("@/lib/connections/credential");
const { listClientConnections } = await import("@/lib/store/bound/connections");
const { playWikiEdit, publishedPage, resetTestConnections } = await import("@/lib/connections/test-adapter");
const { reviewFences } = await import("@/lib/artefact-review");
const { forgetScans } = await import("@/lib/artefact-secrets");
const { PERSON_HEADER } = await import("@/lib/sign-in");
const { SIGHT_HEADER } = await import("@/lib/access");
const { signInPerson } = await import("@/lib/store/bound/people");
const { GET, POST } = await import("./route");
const { runPublish } = await import("@/lib/artefact-publish");
const { getDocVersion } = await import("@/lib/store/bound/doc-versions");
const { publishUseOf } = await import("@/lib/store/bound/connections");
const { connection } = await import("@/lib/store/bound/connection");
const check = await import("@/lib/connections/check");
const { adapterFor } = check;

// The Admin who presses, as the proxy names a person signed in.
const jo = await signInPerson({ issuer: "test", subject: `jo-${Math.random()}`, name: "Jo Bloggs" });

const tag = () => Math.random().toString(36).slice(2, 8);
const SITE = "acme.atlassian.net";
const ARCH = { space: "ARCH", parent: "123456" };
const BODY = "## Context\n\nPlain words.\n\n```mermaid\nflowchart LR\n  a --> b\n```\n";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

const admin: Record<string, string> = { [PERSON_HEADER]: `person:${jo.id}` };
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const read = async (id: string, headers: Record<string, string> = admin) => (await GET(new Request(`http://x/api/docs/${id}/publish`, { headers }), params(id))).json();
/** A press as the dialog frames it (`frameSend`): the version and the place, and the PNGs it drew, each under its fence's hash. */
type PressBody = { version: number; space: string; parent: string; pngs?: { hash: string; bytes: Uint8Array }[] };
const framed = ({ pngs = [], ...head }: PressBody) => frameSend({ ...head, diagrams: pngs.map((p) => ({ hash: p.hash, bytes: p.bytes.length })) }, pngs.map((p) => p.bytes));
const press = (id: string, body: PressBody, headers: Record<string, string> = admin) =>
  POST(new Request(`http://x/api/docs/${id}/publish`, { method: "POST", headers: { "content-type": "application/octet-stream", ...headers }, body: framed(body) as BodyInit }), params(id));
/** A press made again while the scan reads the version, as the dialog asks again with the same body. */
async function pressed(id: string, body: PressBody, headers: Record<string, string> = admin) {
  let res = await press(id, body, headers);
  for (let i = 0; res.status === 202 && i < 20; i++) {
    await new Promise((done) => setImmediate(done));
    res = await press(id, body, headers);
  }
  return res;
}
/** One PNG for each of a body's diagrams, as the dialog draws them. */
const drawnFor = (content: string, bytes = PNG) => reviewFences(content).map((f) => ({ hash: f.hash, bytes }));
const said = async (res: Response) => ({ status: res.status, body: (await res.json()) as Record<string, unknown> });

/** A managed product of its own client, with a repo, publishing through the client's Confluence connection, and an artefact at ARCH. */
async function aWorld({ place = ARCH as { space: string; parent: string } | null, use = true, said = "" } = {}) {
  const client = await createClient(`Acme ${tag()}`);
  const credential = { value: `service: afk-acme\npage: ARCH | 123456 | Solution designs | - | Designs live here.\npage: OPS | 77 | Runbooks | - | x${said}` };
  const wiki = await connectClient(client.id, { tool: "confluence", reach: SITE, credential, lapsesAt: "2027-02-03" }, { personId: null });
  const product = (await getProduct((await createProduct(`Shop ${tag()}`, { clientId: client.id })).id))!;
  await createProductRepo(product.id, "app");
  if (use) await useForPublishing(product, wiki.id);
  const doc = await createDoc({ productId: product.id, artefact: true }, `High-level design ${tag()}`, BODY, "", null, { confluence: place ? JSON.stringify(place) : null });
  return { client, product, doc };
}

/** Version `version` sent for review, with its diagram, as the review route writes it. */
const sendIt = (id: string, version = 1, content = BODY) =>
  sendForReview({ documentId: id, version, how: "link", lastsMs: 86_400_000, diagrams: reviewFences(content).map((f) => ({ hash: f.hash, bytes: PNG })), by: { id: "jo", name: "Jo Bloggs" } });

/** A new version of the artefact, sent for review. */
async function nextVersion(id: string, version: number, content = `${BODY}\nMore.\n`) {
  await updateDoc(id, { content });
  await sendIt(id, version, content);
}

const at = (place = ARCH) => ({ version: 1, ...place });

beforeEach(() => {
  forgetScans();
  scan.found = false;
});
afterEach(() => resetTestConnections());

describe("/api/docs/[id]/publish (AFK-14487)", () => {
  it("publishes an Admin's press: the page and its diagram under the parent, recorded by the artefact, with who and which version", async () => {
    const { doc } = await aWorld();
    await sendIt(doc.id);
    expect(await read(doc.id)).toMatchObject({ place: ARCH, target: { version: 1, title: doc.title, place: ARCH }, published: null, refusal: null, publishing: false, use: true });
    const res = await pressed(doc.id, at());
    expect(await said(res)).toMatchObject({ status: 201, body: { publish: { version: 1, by: "Jo Bloggs" } } });
    const page = (await artefactPageOf(doc.id))!;
    expect(page).toMatchObject({ pageId: "90001", place: `${SITE}/ARCH`, parent: "123456", parentTitle: "Solution designs", title: doc.title, documentVersion: 1, pageVersion: 2 });
    const held = publishedPage("confluence", SITE, page.pageId)!;
    expect({ space: held.space, parent: held.parent, files: [...held.files.keys()] }).toEqual({ space: "ARCH", parent: "123456", files: [`${reviewFences(BODY)[0].hash}.png`] });
    expect(held.body).toContain(`ri:filename="${reviewFences(BODY)[0].hash}.png"`);
    const { latest } = await artefactPublishes(doc.id);
    expect(latest).toMatchObject({ state: "published", version: 1, place: ARCH, pageId: "90001", pageVersion: 2, by: { name: "Jo Bloggs" } });
    // Published, nothing newer sent: no press is offered, and the row names the page.
    expect(await read(doc.id)).toMatchObject({ target: null, published: { version: 1, by: "Jo Bloggs", place: ARCH, parentTitle: "Solution designs", url: expect.stringContaining("/pages/90001") } });
  });

  it("puts each diagram on a new page before the body that names it, so a person's edit in Confluence's editor keeps them (AFK-14755)", async () => {
    const two = `${BODY}\n\`\`\`mermaid\nflowchart TD\n  c --> d\n\`\`\`\n`;
    const { doc } = await aWorld();
    await updateDoc(doc.id, { content: two });
    await sendIt(doc.id, 2, two);
    expect((await pressed(doc.id, { ...at(), version: 2 })).status).toBe(201);
    playWikiEdit("confluence", SITE, "90001", { by: "Priya Shah", body: (b) => b.replace("Plain words.", "Plain words, edited.") });
    const held = publishedPage("confluence", SITE, "90001")!;
    expect(held.body).toContain("Plain words, edited.");
    expect(held.body).not.toContain("UNKNOWN_ATTACHMENT");
    expect([...held.body.matchAll(/ri:filename="([^"]+)"/g)].map((m) => m[1])).toEqual(reviewFences(two).map((f) => `${f.hash}.png`));
  });

  it("writes a later version's new diagram onto the page before the body that names it (AFK-14755)", async () => {
    const { doc } = await aWorld();
    await sendIt(doc.id);
    expect((await pressed(doc.id, at())).status).toBe(201);
    const two = `${BODY}\n\`\`\`mermaid\nflowchart TD\n  c --> d\n\`\`\`\n`;
    await nextVersion(doc.id, 2, two);
    expect((await pressed(doc.id, { ...at(), version: 2 })).status).toBe(201);
    playWikiEdit("confluence", SITE, "90001", { by: "Priya Shah" });
    const held = publishedPage("confluence", SITE, "90001")!;
    expect({ version: held.version, unknown: held.body.includes("UNKNOWN_ATTACHMENT"), files: [...held.files.keys()].sort() }).toEqual({ version: 4, unknown: false, files: reviewFences(two).map((f) => `${f.hash}.png`).sort() });
  });

  it("makes a page of a version with no diagrams in one write (AFK-14755)", async () => {
    const plain = "## Context\n\nPlain words.\n";
    const { doc } = await aWorld();
    await updateDoc(doc.id, { content: plain });
    await sendIt(doc.id, 2, plain);
    expect((await pressed(doc.id, { ...at(), version: 2 })).status).toBe(201);
    expect(await artefactPageOf(doc.id)).toMatchObject({ documentVersion: 2, pageVersion: 1 });
    expect(publishedPage("confluence", SITE, "90001")!.body).toContain("Plain words.");
  });

  it("refuses the body where someone edits the page while its files go, leaving their edit (AFK-14755)", async () => {
    const { doc } = await aWorld();
    await sendIt(doc.id);
    expect((await pressed(doc.id, at())).status).toBe(201);
    await nextVersion(doc.id, 2);
    // Priya saves her edit the moment afk's first file lands.
    let edited = false;
    const spy = vi.spyOn(check, "adapterFor").mockImplementation((tool) => {
      const a = adapterFor(tool)!;
      const port = a.publish!;
      const attach: typeof port.attach = async (ctx, pageId, file) => {
        await port.attach(ctx, pageId, file);
        if (!edited) playWikiEdit("confluence", SITE, pageId, { by: "Priya Shah", body: (b) => b.replace("Plain words.", "Plain words, Priya's.") });
        edited = true;
      };
      return { ...a, publish: { ...port, attach } };
    });
    expect((await pressed(doc.id, { ...at(), version: 2 })).status).toBe(422);
    spy.mockRestore();
    expect(publishedPage("confluence", SITE, "90001")).toMatchObject({ version: 3, by: "Priya Shah", body: expect.stringContaining("Plain words, Priya's.") });
    expect(await artefactPageOf(doc.id)).toMatchObject({ documentVersion: 1, pageVersion: 2 });
  });

  it("refuses every machine and session, and a Member, before anything is read or sent", async () => {
    const { doc, product } = await aWorld();
    await sendIt(doc.id);
    for (const who of ["runner:abc", "driver:somehost", "mac:m1", "cell:c1"]) {
      expect([who, await said(await press(doc.id, at(), { [PERSON_HEADER]: who }))]).toEqual([who, { status: 403, body: { error: expect.stringMatching(/a person's press alone, never a session's, a driver's or a machine's/) } }]);
    }
    expect((await press(doc.id, at(), {})).status).toBe(403);
    const member = { [PERSON_HEADER]: "person:sam", [SIGHT_HEADER]: JSON.stringify({ all: null, clients: {}, products: { [product.id]: "member" } }) };
    expect(await said(await press(doc.id, at(), member))).toEqual({ status: 403, body: { error: "Only an Admin of the product publishes the product's artefacts" } });
    expect(await artefactPageOf(doc.id)).toBeNull();
    expect((await artefactPublishes(doc.id)).latest).toBeNull();
  });

  it("refuses an older version than the newest, sent or not, and one with nothing newer to publish (AFK-14935)", async () => {
    const { doc } = await aWorld();
    await sendIt(doc.id);
    const unsent = `${BODY}\nUnsent.\n`;
    await updateDoc(doc.id, { content: unsent });
    expect(await said(await press(doc.id, at()))).toMatchObject({ status: 409, body: { error: expect.stringMatching(/version 2 is the newest version, not version 1/) } });
    expect((await pressed(doc.id, { ...at(), version: 2, pngs: drawnFor(unsent) })).status).toBe(201);
    expect(await said(await press(doc.id, at()))).toMatchObject({ status: 422, body: { error: expect.stringMatching(/version 2 is published already, and the artefact has no newer version/) } });
    expect(await said(await press(doc.id, { ...at(), version: 2 }))).toMatchObject({ status: 422, body: { error: expect.stringMatching(/version 2 is published already/) } });
    expect(await read(doc.id)).toMatchObject({ target: null, published: { version: 2 } });
  });

  it("refuses a press whose place differs from the one the version records, and a version that records none", async () => {
    const { doc } = await aWorld();
    await sendIt(doc.id);
    expect(await said(await press(doc.id, at({ space: "ARCH", parent: "999" })))).toMatchObject({
      status: 409,
      body: { error: "the dialog showed page 999 in space ARCH, and version 1 records page 123456 in space ARCH, so nothing was published. Open Publish to Confluence… again." },
    });
    const bare = await aWorld({ place: null });
    await sendIt(bare.doc.id);
    expect(await said(await press(bare.doc.id, at()))).toMatchObject({ status: 422, body: { error: expect.stringMatching(/version 1 names no place in Confluence/) } });
    expect(await artefactPageOf(doc.id)).toBeNull();
  });

  it("refuses a product with no publish use, and a version holding a secret, sending nothing", async () => {
    const none = await aWorld({ use: false });
    await sendIt(none.doc.id);
    expect(await said(await press(none.doc.id, at()))).toMatchObject({ status: 422, body: { error: expect.stringMatching(/has no connection to publish through/) } });
    const { doc } = await aWorld();
    await sendIt(doc.id);
    scan.found = true;
    expect(await said(await pressed(doc.id, at()))).toMatchObject({ status: 422, body: { error: expect.stringMatching(/^gitleaks found a secret in .*, so version 1 wasn't published\.$/) } });
    expect([await artefactPageOf(doc.id), (await artefactPublishes(doc.id)).latest]).toEqual([null, null]);
  });

  it("updates its own page with a later version, retitled, by the artefact and never by its title", async () => {
    const { doc } = await aWorld();
    await sendIt(doc.id);
    expect((await pressed(doc.id, at())).status).toBe(201);
    await updateDoc(doc.id, { title: "High-level design, retitled", content: `${BODY}\nMore.\n` });
    await sendIt(doc.id, 2, `${BODY}\nMore.\n`);
    expect((await pressed(doc.id, { ...at(), version: 2 })).status).toBe(201);
    expect(await artefactPageOf(doc.id)).toMatchObject({ pageId: "90001", title: "High-level design, retitled", documentVersion: 2, pageVersion: 3 });
    expect(publishedPage("confluence", SITE, "90001")).toMatchObject({ title: "High-level design, retitled", version: 3 });
    expect(publishedPage("confluence", SITE, "90002")).toBeUndefined();
  });

  it("refuses a later version where someone edited the page in Confluence since, naming who and when, and leaves the page as it is", async () => {
    const { doc } = await aWorld();
    await sendIt(doc.id);
    expect((await pressed(doc.id, at())).status).toBe(201);
    playWikiEdit("confluence", SITE, "90001", { by: "Priya Shah", at: "2026-12-20T14:05:00.000Z" });
    const before = publishedPage("confluence", SITE, "90001")!.body;
    await nextVersion(doc.id, 2);
    const res = await pressed(doc.id, { ...at(), version: 2 });
    expect(await said(res)).toMatchObject({
      status: 422,
      body: { error: "Priya Shah edited the page in Confluence on 20 Dec 2026 at 14:05 UTC, after afk published version 1, so afk left the page as it is" },
    });
    expect(publishedPage("confluence", SITE, "90001")).toMatchObject({ version: 3, by: "Priya Shah", body: before });
    expect(await read(doc.id)).toMatchObject({ refusal: { version: 2, by: "Jo Bloggs", words: expect.stringMatching(/^Priya Shah edited the page/) }, published: { version: 1 }, target: { version: 2 } });
  });

  it("refuses a version whose place differs from the published page's, naming the page", async () => {
    const { doc } = await aWorld();
    await sendIt(doc.id);
    expect((await pressed(doc.id, at())).status).toBe(201);
    // A version written before the first publish may name another place (AFK-14470's term d): written here as the store would hold one.
    await updateDoc(doc.id, { content: `${BODY}\nMoved.\n`, confluence: JSON.stringify({ space: "OPS", parent: "77" }) });
    await sendIt(doc.id, 2, `${BODY}\nMoved.\n`);
    expect(await said(await press(doc.id, { version: 2, space: "OPS", parent: "77" }))).toMatchObject({
      status: 422,
      body: { error: expect.stringMatching(/^afk published this artefact as page 90001, under page 123456 in space ARCH, and a published page stays where it is/) },
    });
  });

  it("records a new page the moment Confluence makes it, so a publish whose files were refused writes that page next time", async () => {
    const { doc, client } = await aWorld({ said: "\nattaching: You don't have permission to add attachments" });
    await sendIt(doc.id);
    expect(await said(await pressed(doc.id, at()))).toMatchObject({ status: 422, body: { error: expect.stringMatching(/Confluence said 403 You don't have permission to add attachments/) } });
    expect(await artefactPageOf(doc.id)).toMatchObject({ pageId: "90001", documentVersion: null, pageVersion: 1 });
    expect(await read(doc.id)).toMatchObject({ published: null, target: { version: 1 }, refusal: { version: 1 } });
    // The client's Admin grants the permission: the same connection, its key said again without the refusal.
    const [wiki] = (await listClientConnections(client.id)).filter((c) => c.tool === "confluence");
    await writeConnectionCredential(client.id, wiki.id, { value: "service: afk-acme\npage: ARCH | 123456 | Solution designs | - | Designs live here." });
    expect((await readConnectionCredential(wiki.credentialRef)).value).not.toMatch(/attaching/);
    expect((await pressed(doc.id, at())).status).toBe(201);
    expect(await artefactPageOf(doc.id)).toMatchObject({ pageId: "90001", documentVersion: 1, pageVersion: 2 });
    expect(publishedPage("confluence", SITE, "90002")).toBeUndefined();
  });

  it("reads the page again under its claim, so a press that passed with no page refuses once another made one elsewhere, leaving it unmoved", async () => {
    const { doc, product } = await aWorld();
    await sendIt(doc.id);
    expect((await pressed(doc.id, at())).status).toBe(201);
    // A press that read no page before its claim, for a version naming OPS: by the time it holds the claim, the page stands under ARCH.
    const claim = (await claimPublish({ documentId: doc.id, version: 1, place: { space: "OPS", parent: "77" }, by: null }))!;
    const ended = await runPublish({
      claim,
      doc: { id: doc.id, productId: product.id, clientId: product.clientId },
      version: (await getDocVersion(doc.id, 1))!,
      place: { space: "OPS", parent: "77" },
      connection: (await publishUseOf(product.id))!.connection,
    });
    expect(ended).toMatchObject({ state: "refused", words: expect.stringMatching(/^afk published this artefact as page 90001, under page 123456 in space ARCH, and a published page stays where it is/) });
    expect(publishedPage("confluence", SITE, "90001")).toMatchObject({ space: "ARCH", parent: "123456", version: 2 });
  });

  it("refuses a press while another holds the artefact's claim, and takes one that lapsed", async () => {
    const { doc } = await aWorld();
    await sendIt(doc.id);
    await claimPublish({ documentId: doc.id, version: 1, place: ARCH, by: null });
    expect(await said(await pressed(doc.id, at()))).toMatchObject({ status: 409, body: { error: expect.stringMatching(/another publish of this artefact is under way/) } });
    expect((await read(doc.id)).publishing).toBe(true);
    const lapsed = await aWorld();
    await sendIt(lapsed.doc.id);
    await claimPublish({ documentId: lapsed.doc.id, version: 1, place: ARCH, by: null }, Date.now() - 11 * 60_000);
    expect((await pressed(lapsed.doc.id, at())).status).toBe(201);
  });

  it("gives Confluence's own refusal in its words, recorded, and a parent outside the space in afk's", async () => {
    const clash = await aWorld();
    // A page titled as the artefact's version already stands in the space.
    await updateDoc(clash.doc.id, { title: "Solution designs" });
    await sendIt(clash.doc.id, 2);
    expect(await said(await pressed(clash.doc.id, { ...at(), version: 2 }))).toMatchObject({ status: 422, body: { error: expect.stringMatching(/Confluence said 400 A page with this title already exists/) } });
    expect((await artefactPublishes(clash.doc.id)).latest).toMatchObject({ state: "refused", words: expect.stringMatching(/Confluence said 400/) });
    const astray = await aWorld({ place: { space: "OPS", parent: "123456" } });
    await sendIt(astray.doc.id);
    expect(await said(await pressed(astray.doc.id, at({ space: "OPS", parent: "123456" })))).toMatchObject({ status: 422, body: { error: "Page 123456 is in space ARCH, not OPS." } });
  });
});

/** The Publish dialog's read, with the parent page's title read in Confluence. */
const readParent = async (id: string, headers: Record<string, string> = admin) =>
  (await GET(new Request(`http://x/api/docs/${id}/publish?parent=1`, { headers }), params(id))).json() as Promise<Record<string, unknown>>;

describe("the parent page's title (AFK-14528)", () => {
  it("reads the title of the parent Publish would write under for an Admin's dialog, and only when asked", async () => {
    const { doc } = await aWorld();
    await sendIt(doc.id);
    expect(await readParent(doc.id)).toMatchObject({ target: { version: 1, place: ARCH }, parentTitle: "Solution designs" });
    const plain = await read(doc.id);
    expect(["parentTitle" in plain, "parentUnread" in plain]).toEqual([false, false]);
  });

  it("reads nothing for a reader who isn't an Admin of the product, a Member included", async () => {
    const { doc, product } = await aWorld();
    await sendIt(doc.id);
    for (const role of ["member", "viewer"]) {
      const sight = { [PERSON_HEADER]: "person:sam", [SIGHT_HEADER]: JSON.stringify({ all: null, clients: {}, products: { [product.id]: role } }) };
      const answer = await readParent(doc.id, sight);
      // Every read gives one of the two, so neither means none was made.
      expect([role, answer.target, "parentTitle" in answer, "parentUnread" in answer]).toEqual([role, expect.objectContaining({ version: 1 }), false, false]);
    }
  });

  it("reads the parent of the version Publish would publish, the newest, sent or not (AFK-14935)", async () => {
    const { doc } = await aWorld();
    await sendIt(doc.id);
    await updateDoc(doc.id, { content: `${BODY}\nMoved.\n`, confluence: JSON.stringify({ space: "OPS", parent: "77" }) });
    expect(await readParent(doc.id)).toMatchObject({ place: { space: "OPS", parent: "77" }, target: { version: 2, place: { space: "OPS", parent: "77" } }, parentTitle: "Runbooks" });
  });

  it("reads nothing where there is no target, no place or no use", async () => {
    const unsent = await aWorld();
    await sendIt(unsent.doc.id);
    expect((await pressed(unsent.doc.id, at())).status).toBe(201);
    const noPlace = await aWorld({ place: null });
    await sendIt(noPlace.doc.id);
    const noUse = await aWorld({ use: false });
    await sendIt(noUse.doc.id);
    for (const { doc } of [unsent, noPlace, noUse]) {
      const answer = await readParent(doc.id);
      expect(["parentTitle" in answer, "parentUnread" in answer]).toEqual([false, false]);
    }
  });

  it("answers 200 with why where the read fails: Confluence's refusal, or a key afk can't read", async () => {
    const astray = await aWorld({ place: { space: "OPS", parent: "123456" } });
    await sendIt(astray.doc.id);
    const res = await GET(new Request(`http://x/api/docs/${astray.doc.id}/publish?parent=1`, { headers: admin }), params(astray.doc.id));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ target: { version: 1 }, parentUnread: "Page 123456 is in space ARCH, not OPS." });
    const keyless = await aWorld();
    await sendIt(keyless.doc.id);
    rmSync((await publishUseOf(keyless.product.id))!.connection.credentialRef);
    const answer = await readParent(keyless.doc.id);
    expect([answer.parentTitle, answer.parentUnread]).toEqual([undefined, expect.stringMatching(/^the connection's key .* can't be read$/)]);
  });

  it("names a published page's parent by id where no publish has read its title", async () => {
    const { doc } = await aWorld();
    await sendIt(doc.id);
    expect((await pressed(doc.id, at())).status).toBe(201);
    await connection.db.prepare("UPDATE wiki_pages SET parent_title = NULL WHERE document_id = ?").run(doc.id);
    expect(await read(doc.id)).toMatchObject({ published: { version: 1, place: ARCH, parentTitle: null } });
  });
});

describe("publishing a version nobody sent for review (AFK-14935)", () => {
  it("names the newest version's diagrams to draw, publishes the press's PNGs, and keeps them with the version", async () => {
    const { doc } = await aWorld();
    const fences = reviewFences(BODY);
    expect(await read(doc.id)).toMatchObject({ target: { version: 1, place: ARCH, draw: fences.map((f) => ({ hash: f.hash, source: f.source, alt: f.alt })) } });
    const drawn = new Uint8Array([...PNG, 9]);
    expect(await said(await pressed(doc.id, { ...at(), pngs: drawnFor(BODY, drawn) }))).toMatchObject({ status: 201, body: { publish: { version: 1, by: "Jo Bloggs" } } });
    expect(new Uint8Array((await getArtefactDiagram(doc.id, 1, fences[0].hash))!)).toEqual(drawn);
    // The stand-in keeps each file's size: 12 bytes is the press's PNG, never the 11 of a send's.
    expect(publishedPage("confluence", SITE, "90001")!.files.get(`${fences[0].hash}.png`)).toBe(drawn.length);
    // A later send of the version shows the pictures that were published, never its own.
    await sendIt(doc.id);
    expect(new Uint8Array((await getArtefactDiagram(doc.id, 1, fences[0].hash))!)).toEqual(drawn);
  });

  it("names nothing to draw where a send kept the version's pictures, and publishes those", async () => {
    const { doc } = await aWorld();
    await sendIt(doc.id);
    expect(await read(doc.id)).toMatchObject({ target: { version: 1, draw: [] } });
    expect((await pressed(doc.id, at())).status).toBe(201);
    expect(publishedPage("confluence", SITE, "90001")!.files.get(`${reviewFences(BODY)[0].hash}.png`)).toBe(PNG.length);
  });

  it("publishes a version with no diagrams carrying none", async () => {
    const { doc } = await aWorld();
    await updateDoc(doc.id, { content: "## Context\n\nPlain words.\n" });
    expect(await read(doc.id)).toMatchObject({ target: { version: 2, draw: [] } });
    expect((await pressed(doc.id, { ...at(), version: 2 })).status).toBe(201);
  });

  it("refuses a set that doesn't match the version, and keeps nothing of it", async () => {
    const { doc } = await aWorld();
    const [fence] = reviewFences(BODY);
    const notPng = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const big = new Uint8Array(MAX_DIAGRAM_BYTES + 1);
    big.set(PNG);
    const answers = {
      none: await said(await press(doc.id, at())),
      extra: await said(await press(doc.id, { ...at(), pngs: [...drawnFor(BODY), { hash: "f".repeat(64), bytes: PNG }] })),
      twice: await said(await press(doc.id, { ...at(), pngs: [...drawnFor(BODY), ...drawnFor(BODY)] })),
      notPng: await said(await press(doc.id, { ...at(), pngs: [{ hash: fence.hash, bytes: notPng }] })),
      big: (await press(doc.id, { ...at(), pngs: [{ hash: fence.hash, bytes: big }] })).status,
      kept: await artefactDiagramHashes(doc.id, 1),
      page: await artefactPageOf(doc.id),
    };
    expect(answers).toEqual({
      none: { status: 409, body: { error: "afk holds no pictures of version 1's diagrams, and the press carried none, so nothing was published. Open Publish to Confluence… again." } },
      extra: { status: 422, body: { error: `the diagram ${"f".repeat(12)} is none of this version's, so nothing was published.` } },
      twice: { status: 422, body: { error: `the diagram ${fence.hash.slice(0, 12)} was sent twice, so nothing was published.` } },
      notPng: { status: 422, body: { error: `the diagram ${fence.hash.slice(0, 12)} isn't a PNG, so nothing was published.` } },
      big: 400,
      kept: [],
      page: null,
    });
  });

  it("refuses a press carrying pictures for a version that holds them, leaving the stored set", async () => {
    const { doc } = await aWorld();
    await sendIt(doc.id);
    const other = new Uint8Array([...PNG, 5]);
    expect(await said(await press(doc.id, { ...at(), pngs: drawnFor(BODY, other) }))).toEqual({
      status: 409,
      body: { error: "afk holds the pictures of version 1's diagrams already, and never replaces them, so nothing was published. Open Publish to Confluence… again." },
    });
    expect(new Uint8Array((await getArtefactDiagram(doc.id, 1, reviewFences(BODY)[0].hash))!)).toEqual(PNG);
  });

  it("keeps the pictures only once the scan passes, so the same body asked again while it runs publishes", async () => {
    const { doc } = await aWorld();
    const body = { ...at(), pngs: drawnFor(BODY) };
    const first = await press(doc.id, body);
    expect([first.status, await artefactDiagramHashes(doc.id, 1)]).toEqual([202, []]);
    expect((await pressed(doc.id, body)).status).toBe(201);
    expect(await artefactDiagramHashes(doc.id, 1)).toEqual([reviewFences(BODY)[0].hash]);
  });

  it("refuses where a send kept the version's pictures while the press waited on the scan", async () => {
    const { doc } = await aWorld();
    const body = { ...at(), pngs: drawnFor(BODY, new Uint8Array([...PNG, 5])) };
    expect((await press(doc.id, body)).status).toBe(202);
    await sendIt(doc.id);
    expect(await said(await pressed(doc.id, body))).toMatchObject({ status: 409, body: { error: expect.stringMatching(/already, and never replaces them/) } });
    expect(new Uint8Array((await getArtefactDiagram(doc.id, 1, reviewFences(BODY)[0].hash))!)).toEqual(PNG);
  });

  it("refuses a secret before keeping any picture, and a body past its cap before reading it", async () => {
    const { doc } = await aWorld();
    scan.found = true;
    expect(await said(await pressed(doc.id, { ...at(), pngs: drawnFor(BODY) }))).toMatchObject({ status: 422, body: { error: expect.stringMatching(/wasn't published\.$/) } });
    expect(await artefactDiagramHashes(doc.id, 1)).toEqual([]);
    const res = await press(doc.id, at(), { ...admin, "content-length": String(SEND_BODY_MAX + 1) });
    expect(res.status).toBe(413);
  });
});

describe("a press from a tab on the release before (AFK-14950)", () => {
  /** The release before's press as its `post` sends it (`bodyInit`): the version and the place as JSON, no diagrams. */
  const oldPress = (id: string, body: unknown) =>
    POST(new Request(`http://x/api/docs/${id}/publish`, { method: "POST", headers: { "content-type": "application/json", ...admin }, body: typeof body === "string" ? body : JSON.stringify(body) }), params(id));
  async function oldPressed(id: string, body: unknown) {
    let res = await oldPress(id, body);
    for (let i = 0; res.status === 202 && i < 20; i++) {
      await new Promise((done) => setImmediate(done));
      res = await oldPress(id, body);
    }
    return res;
  }
  const untouched = async (id: string) => ({ page: await artefactPageOf(id), latest: (await artefactPublishes(id)).latest, kept: await artefactDiagramHashes(id, 1) });

  it("publishes a version sent for review before the delivery, its stored set with it", async () => {
    const { doc } = await aWorld();
    await sendIt(doc.id);
    expect(await said(await oldPressed(doc.id, { version: 1, ...ARCH }))).toMatchObject({ status: 201, body: { publish: { version: 1, by: "Jo Bloggs" } } });
    expect(publishedPage("confluence", SITE, "90001")!.files.get(`${reviewFences(BODY)[0].hash}.png`)).toBe(PNG.length);
    expect((await artefactPublishes(doc.id)).latest).toMatchObject({ state: "published", version: 1, place: ARCH });
  });

  it("publishes a version with no diagrams, and carries no diagrams whatever its JSON names", async () => {
    const { doc } = await aWorld();
    await updateDoc(doc.id, { content: "## Context\n\nPlain words.\n" });
    const res = await oldPressed(doc.id, { version: 2, ...ARCH, diagrams: [{ hash: "f".repeat(64), bytes: 3 }] });
    expect(res.status).toBe(201);
    expect([...publishedPage("confluence", SITE, "90001")!.files.keys()]).toEqual([]);
  });

  it("refuses a mermaid version holding no stored set, as a framed press with no PNGs, keeping and publishing nothing", async () => {
    const { doc } = await aWorld();
    expect(await said(await oldPress(doc.id, { version: 1, ...ARCH }))).toEqual({
      status: 409,
      body: { error: "afk holds no pictures of version 1's diagrams, and the press carried none, so nothing was published. Open Publish to Confluence… again." },
    });
    expect(await untouched(doc.id)).toEqual({ page: null, latest: null, kept: [] });
  });

  it("refuses an older version, another place and a secret, as a framed press, publishing nothing", async () => {
    const { doc } = await aWorld();
    await sendIt(doc.id);
    await updateDoc(doc.id, { content: "## Context\n\nUnsent.\n" });
    expect(await said(await oldPress(doc.id, { version: 1, ...ARCH }))).toMatchObject({ status: 409, body: { error: expect.stringMatching(/version 2 is the newest version, not version 1/) } });
    expect(await said(await oldPress(doc.id, { version: 2, space: "ARCH", parent: "999" }))).toMatchObject({ status: 409, body: { error: expect.stringMatching(/^the dialog showed page 999 in space ARCH, and version 2 records page 123456/) } });
    scan.found = true;
    expect(await said(await oldPressed(doc.id, { version: 2, ...ARCH }))).toMatchObject({ status: 422, body: { error: expect.stringMatching(/wasn't published\.$/) } });
    expect([await artefactPageOf(doc.id), (await artefactPublishes(doc.id)).latest]).toEqual([null, null]);
  });

  it("refuses a body that isn't the old press, and one past its cap, before anything is read", async () => {
    const { doc } = await aWorld();
    await sendIt(doc.id);
    const shape = "a press names the version, the space and the parent page the dialog showed";
    expect({
      noPlace: await said(await oldPress(doc.id, { version: 1 })),
      noVersion: await said(await oldPress(doc.id, ARCH)),
      notJson: await said(await oldPress(doc.id, "{version")),
      big: await said(await oldPress(doc.id, { version: 1, ...ARCH, pad: "x".repeat(4 * 1024) })),
    }).toEqual({
      noPlace: { status: 400, body: { error: shape } },
      noVersion: { status: 400, body: { error: "say which version to publish" } },
      notJson: { status: 400, body: { error: shape } },
      big: { status: 413, body: { error: "a press is at most 4096 bytes" } },
    });
    expect([await artefactPageOf(doc.id), (await artefactPublishes(doc.id)).latest]).toEqual([null, null]);
  });
});
