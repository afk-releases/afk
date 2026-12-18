import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withRequestNote } from "@/lib/request-note";
import { PERSON_HEADER } from "@/lib/sign-in";
import { createDoc, updateDoc } from "@/lib/store/bound/docs";
import { createProduct, createProductRepo } from "@/lib/store/bound/products";
import { artefactDiagramHashes, getArtefactShare, listLiveArtefactShares } from "@/lib/store/bound/artefact-reviews";
import { reviewFences } from "@/lib/artefact-review";
import { frameSend, MAX_DIAGRAM_BYTES, SEND_BODY_MAX } from "@/lib/review-send";
import { forgetScans } from "@/lib/artefact-secrets";
import { GITLEAKS_FOUND_EXIT } from "@/lib/public-guard";
import type { CheckOutcome } from "@/lib/check-place/shared";

/**
 * Sending an artefact's version for review (AFK-14486, the Security
 * standard's *Routes*): a person's press alone at every route and method;
 * afk's redaction rules, the diagrams and gitleaks before anything is
 * written; a link of at least 24 random bytes, 30 days unless told
 * otherwise and never past 90; Print for review's hour; and a revoke.
 */

const scan = vi.hoisted(() => ({ outcome: (): CheckOutcome => ({ state: "passed", output: "" }) as CheckOutcome, runs: 0, inRequest: [] as boolean[] }));
vi.mock("@/lib/lander", async () => {
  const { requestNote } = await import("@/lib/request-note");
  return {
    secretsOfText: async () => {
      scan.runs++;
      // Whether the scan ran inside the press's request, whose note would count its forks (AFK-1806).
      scan.inRequest.push(requestNote() !== undefined);
      return scan.outcome();
    },
  };
});
// A cell to scan in: the suite's board is a dev server's, which has none.
vi.mock("@/lib/check-place", () => ({ placeFor: () => ({ where: "cell" }) }));

const { GET, POST } = await import("./route");
const { DELETE } = await import("./[share]/route");

const PERSON = "loopback";
const MACHINES = ["runner:abc", "driver:somehost", "mac:m1", "cell:c1", null];
const BODY = "# Context\n\nPlain words.\n\n```mermaid\nflowchart LR\n  a --> b\n```\n";
const KEY = ["AKIA", "BOGUSBOGUS234567"].join("");

const png = (size = 24) => {
  const b = new Uint8Array(size);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return b;
};

let n = 0;
async function anArtefact(content = BODY, { repo = true } = {}) {
  const product = await createProduct(`Reviewed ${++n}`);
  if (repo) await createProductRepo(product.id, "app");
  const doc = await createDoc({ productId: product.id, artefact: true }, `High-level design ${n}`, content);
  return { product, doc };
}

const as = (who: string | null): Record<string, string> => (who ? { [PERSON_HEADER]: who } : {});
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const read = (id: string, who: string | null = PERSON) => GET(new Request(`http://x/api/docs/${id}/reviews`, { headers: as(who) }), params(id));
const post = (id: string, body: Uint8Array, who: string | null = PERSON, headers: Record<string, string> = {}) =>
  POST(new Request(`http://x/api/docs/${id}/reviews`, { method: "POST", headers: { "content-type": "application/octet-stream", ...as(who), ...headers }, body: body as BodyInit }), params(id));
const revoke = (id: string, share: string, who: string | null = PERSON) =>
  DELETE(new Request(`http://x/api/docs/${id}/reviews/${share}`, { method: "DELETE", headers: as(who) }), { params: Promise.resolve({ id, share }) });

/** The send the dialog makes of `content`'s version: each fence drawn, under the hash the read gave. */
function sendOf(content: string, opts: { version?: number; how?: "link" | "print"; days?: number; pngs?: Uint8Array[] } = {}) {
  const fences = reviewFences(content);
  const pngs = opts.pngs ?? fences.map(() => png());
  return frameSend({ version: opts.version ?? 1, how: opts.how ?? "link", days: opts.days ?? 30, diagrams: fences.map((f, i) => ({ hash: f.hash, bytes: pngs[i].length })) }, pngs);
}

/** A send pressed until gitleaks' verdict is in, as the dialog asks again. */
async function sent(id: string, body: Uint8Array) {
  let res = await post(id, body);
  for (let i = 0; res.status === 202 && i < 20; i++) {
    await new Promise((done) => setImmediate(done));
    res = await post(id, body);
  }
  return res;
}

beforeEach(() => {
  forgetScans();
  scan.outcome = () => ({ state: "passed", output: "" }) as CheckOutcome;
  scan.runs = 0;
  scan.inRequest = [];
});
afterEach(() => forgetScans());

/** What an answer says: its status and its JSON. */
const said = async (res: Response) => ({ status: res.status, body: (await res.json()) as Record<string, unknown> });

/** What the store holds of an artefact's review: its version 1 diagrams, its live links and its newest send. */
async function held(id: string) {
  const view = (await (await read(id)).json()) as { review: { version: number; how: string } | null };
  return { diagrams: await artefactDiagramHashes(id, 1), live: (await listLiveArtefactShares(id)).length, review: view.review };
}

/** A link's life, from its making to its close, in ms. */
const life = async (id: string) => {
  const share = (await getArtefactShare({ id }))!;
  return { purpose: share.purpose, ms: Date.parse(share.expiresAt) - Date.parse(share.createdAt), tokenBytes: Buffer.from(share.token, "base64url").length };
};

const shareIdOf = async (res: Response) => ((await res.json()) as { review: { share: { id: string } } }).review.share.id;

describe("/api/docs/[id]/reviews (AFK-14486)", () => {
  it("refuses every machine and session at each route and method, before reading a body", async () => {
    const { doc } = await anArtefact();
    const share = await shareIdOf(await sent(doc.id, sendOf(BODY)));
    for (const who of MACHINES) {
      for (const res of [await read(doc.id, who), await post(doc.id, sendOf(BODY), who), await revoke(doc.id, share, who)]) {
        expect([who, await said(res)]).toEqual([who, { status: 403, body: { error: expect.stringMatching(/a person's press alone, never a session's, a driver's or a machine's/) } }]);
      }
    }
    expect((await getArtefactShare({ id: share }))?.revokedAt).toBeNull();
  });

  it("refuses a document that isn't an artefact, and a version the artefact doesn't have", async () => {
    const product = await createProduct(`Tree ${++n}`);
    const tree = await createDoc({ productId: product.id }, "A tree document", BODY);
    const { doc } = await anArtefact();
    expect([(await read(tree.id)).status, (await post(tree.id, sendOf(BODY))).status, await said(await post(doc.id, sendOf(BODY, { version: 2 })))]).toEqual([
      400,
      400,
      { status: 400, body: { error: "this artefact has no version 2" } },
    ]);
  });

  it("gives the newest version's diagrams by the server's hashes, which a send matches", async () => {
    const { doc } = await anArtefact();
    const view = (await (await read(doc.id)).json()) as { version: number; fences: { hash: string; source: string; alt: string }[]; review: null };
    expect(view).toMatchObject({ version: 1, fences: [{ hash: reviewFences(BODY)[0].hash, source: "flowchart LR\n  a --> b", alt: "Diagram 1" }], review: null });
  });

  it("answers 202 while gitleaks reads the version, then makes a link of 32 random bytes lasting 30 days, with its diagram", async () => {
    const { doc } = await anArtefact();
    expect(await said(await post(doc.id, sendOf(BODY)))).toEqual({ status: 202, body: { checking: true } });
    const res = await sent(doc.id, sendOf(BODY));
    const { review } = (await res.json()) as { review: { version: number; how: string; share: { id: string } } };
    expect({ status: res.status, review, life: await life(review.share.id), held: await held(doc.id), runs: scan.runs }).toMatchObject({
      status: 201,
      review: { version: 1, how: "link" },
      life: { purpose: "link", ms: 30 * 86_400_000, tokenBytes: 32 },
      held: { diagrams: [reviewFences(BODY)[0].hash], live: 1, review: { version: 1, how: "link" } },
      runs: 1,
    });
  });

  it("runs gitleaks outside the press's request, so none of its forks count as the request's", async () => {
    const { doc } = await anArtefact();
    const note = { statements: 0, bytes: null };
    await withRequestNote(note, () => post(doc.id, sendOf(BODY)));
    await sent(doc.id, sendOf(BODY));
    expect({ inRequest: scan.inRequest, processes: (note as { processes?: number }).processes }).toEqual({ inRequest: [false], processes: undefined });
  });

  it("lasts up to 90 days and refuses 91", async () => {
    const { doc } = await anArtefact();
    const ninety = await shareIdOf(await sent(doc.id, sendOf(BODY, { days: 90 })));
    expect({ ninety: (await life(ninety)).ms, past: await said(await post(doc.id, sendOf(BODY, { days: 91 }))) }).toEqual({
      ninety: 90 * 86_400_000,
      past: { status: 400, body: { error: "a link lasts from a day to 90 days" } },
    });
  });

  it("prints for review on a link of an hour that no list shows, and records the version as sent", async () => {
    const { doc } = await anArtefact();
    const res = await sent(doc.id, sendOf(BODY, { how: "print" }));
    const { review } = (await res.json()) as { review: { how: string; share: { id: string } } };
    expect({ status: res.status, how: review.how, life: await life(review.share.id), held: await held(doc.id) }).toMatchObject({
      status: 201,
      how: "print",
      life: { purpose: "print", ms: 60 * 60_000 },
      held: { live: 0, review: { how: "print" } },
    });
  });

  it("refuses a version afk's redaction rules read a secret in, naming the line and never the value, and writes nothing", async () => {
    const content = `# Context\n\nPlain.\n\nThe key is ${KEY}.\n`;
    const { doc } = await anArtefact(content);
    expect({ answer: await said(await post(doc.id, sendOf(content))), runs: scan.runs, held: await held(doc.id) }).toEqual({
      answer: { status: 422, body: { error: "afk's redaction rules read a secret in line 5 of the body, so version 1 wasn't sent. Take it out and write a new version." } },
      runs: 0,
      held: { diagrams: [], live: 0, review: null },
    });
  });

  it("refuses a version gitleaks finds a secret in, naming the line, and writes nothing", async () => {
    scan.outcome = () => ({ state: "failed", output: "RuleID:      generic-api-key\nFile:        body.md\nLine:        3\n", exitCode: GITLEAKS_FOUND_EXIT }) as CheckOutcome;
    const { doc } = await anArtefact();
    expect({ answer: await said(await sent(doc.id, sendOf(BODY))), held: await held(doc.id) }).toEqual({
      answer: { status: 422, body: { error: "gitleaks found a secret in line 3 of the body, so version 1 wasn't sent. Take it out and write a new version." } },
      held: { diagrams: [], live: 0, review: null },
    });
  });

  it("refuses where gitleaks stops, and fails closed on a product with no repo", async () => {
    scan.outcome = () => ({ state: "failed", output: "", exitCode: 1 }) as CheckOutcome;
    const { doc } = await anArtefact();
    const bare = await anArtefact(BODY, { repo: false });
    expect({ stopped: await said(await sent(doc.id, sendOf(BODY))), none: await said(await post(bare.doc.id, sendOf(BODY))) }).toEqual({
      stopped: { status: 422, body: { error: expect.stringMatching(/^gitleaks .*, so version 1 wasn't sent\.$/) } },
      none: { status: 422, body: { error: "this artefact's product has no repo for gitleaks to read it under, so version 1 wasn't sent." } },
    });
  });

  it("refuses a set of diagrams that doesn't match, writing none of them", async () => {
    const { doc } = await anArtefact();
    const notPng = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>");
    expect({
      notPng: await said(await post(doc.id, sendOf(BODY, { pngs: [notPng] }))),
      none: await said(await post(doc.id, frameSend({ version: 1, how: "link", days: 30, diagrams: [] }, []))),
      big: (await post(doc.id, sendOf(BODY, { pngs: [png(MAX_DIAGRAM_BYTES + 1)] }))).status,
      held: await held(doc.id),
    }).toEqual({
      notPng: { status: 422, body: { error: expect.stringMatching(/isn't a PNG, so nothing was sent$/) } },
      none: { status: 422, body: { error: expect.stringMatching(/Diagram 1 wasn't sent, so nothing was sent$/) } },
      big: 400,
      held: { diagrams: [], live: 0, review: null },
    });
  });

  it("refuses a body past its cap before reading it", async () => {
    const { doc } = await anArtefact();
    const res = await post(doc.id, sendOf(BODY), PERSON, { "content-length": String(SEND_BODY_MAX + 1) });
    expect(res.status).toBe(413);
  });

  it("writes a second send of a version over the same diagram, and a later version scans afresh", async () => {
    const { doc } = await anArtefact();
    const next = `${BODY}\nMore.\n`;
    const twice = [(await sent(doc.id, sendOf(BODY))).status, (await sent(doc.id, sendOf(BODY))).status];
    const after = { twice, diagrams: (await artefactDiagramHashes(doc.id, 1)).length, runs: scan.runs };
    await updateDoc(doc.id, { content: next });
    const later = (await sent(doc.id, sendOf(next, { version: 2 }))).status;
    expect({ ...after, later, runs2: scan.runs }).toEqual({ twice: [201, 201], diagrams: 1, runs: 1, later: 201, runs2: 2 });
  });

  it("revokes a link at once, and refuses another artefact's link", async () => {
    const { doc } = await anArtefact();
    const other = await anArtefact();
    const id = await shareIdOf(await sent(doc.id, sendOf(BODY)));
    const statuses = [(await revoke(other.doc.id, id)).status, (await revoke(doc.id, id)).status];
    expect({ statuses, revoked: (await getArtefactShare({ id }))!.revokedAt !== null, live: (await listLiveArtefactShares(doc.id)).length }).toEqual({
      statuses: [404, 200],
      revoked: true,
      live: 0,
    });
  });
});
