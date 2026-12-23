import path from "node:path";
import { openHeldSettings, settleHeldSetting } from "../store/bound/audit";
import { addCell } from "../store/bound/cells";
import { createClient } from "../store/bound/clients";
import { createChangingCredential, endCredentialChange, removeCredential } from "../store/bound/credentials";
import { createDesignShare, publishDesign } from "../store/bound/designs";
import { signInPerson } from "../store/bound/people";
import { createProduct, getProduct } from "../store/bound/products";
import { createTeam, fileConversation, proposeTeams as proposeTeamDrafts } from "../store/bound/teams";
import { createDoc, updateDoc } from "../store/bound/docs";
import { getDocVersion } from "../store/bound/doc-versions";
import { sendForReview } from "../store/bound/artefact-reviews";
import { claimPublish, endPublish } from "../store/bound/artefact-publishes";
import { asSent, takeIn } from "../artefact-edit";
import { reviewFences, scanKey, scannedFiles } from "../artefact-review";
import { secretsVerdict } from "../artefact-secrets";
import { frameSend } from "../review-send";
import type { CheckOutcome } from "../check-place/shared";
import { createTodo, fileHold } from "../store/bound/todo-writes";
import { BY_HUMAN } from "../domain/todos";
import { giveGrant } from "../store/bound/reach";
import { grantRole, namePendingGuest } from "../store/bound/roles";
import { pendingExpiry } from "../guests";
import { addCredential } from "../credential-files";
import { movedId, UNCLAIMED } from "../connections/host-move";
import { writeConnectionCredential } from "../connections/credential";
import { putMoved } from "../store/bound/connections";
import { rmSync } from "node:fs";
import { READER_APP_PATH, readReaderApp, writeReaderApp } from "../connections/github-reader";
import { readVercelIntegration, writeVercelIntegration } from "../connections/vercel-integration";
import { connectClient, useForPublishing } from "../connections/connect";
import { CREDENTIALS_DIR } from "../repo-path";
import { writeDeliverySecret } from "../delivery/secrets";
import { PERSON_HEADER } from "../sign-in";
import { isExempt, type ActionBudget, type Board, type Call } from "./harness";

/** What `setup` keeps: an Admin at All clients, a client with no products, a cell, a design, an artefact, and a client for teams. */
export async function clientsSetup(b: Board) {
  const admin = await signInPerson({ issuer: "https://budget.example", subject: "admin", name: "Budget Admin" });
  await grantRole({ personId: admin.id, scope: { kind: "all" }, role: "admin", by: null });
  const client = await createClient("Budget client");
  const cell = await addCell("budget-cell", "Budget cell");
  const p = b.products[0];
  const { design } = await publishDesign({
    owner: { productId: p.id },
    manifest: { title: "A design", boards: [{ file: "a.html", title: "A", frame: "desk" as const, w: 10, h: 10 }], notes: [] },
    files: [],
    note: "The first.",
    sessionId: null,
  });
  b.kept.admin = admin.id;
  b.kept.client = client.id;
  b.kept.cell = cell.id;
  b.kept.design = design.id;
  // An artefact with one diagram, whose sends the review's presses make (AFK-14486).
  b.kept.artefact = (await createDoc({ productId: p.id, artefact: true }, "High-level design", REVIEWED)).id;
  b.kept.ownClient = (await getProduct(p.id))!.clientId;
  // The product's publish use (AFK-14487), on a Confluence connection of its client the stand-in plays, holding the page its artefacts go under.
  const wiki = await connectClient(b.kept.ownClient, { tool: "confluence", reach: "example.atlassian.net", credential: { value: "service: afk-budget\npage: ARCH | 123 | Designs | - | x" }, lapsesAt: "2027-02-03" }, { personId: null });
  await useForPublishing((await getProduct(p.id))!, wiki.id);
  // A client of its own for the teams' presses (AFK-14294), whose unmanaged products grow apart from the kept client's.
  b.kept.teams = (await createClient("Budget teams")).id;
}

/** Where a published artefact goes: the page the stand-in holds in space ARCH. */
const PUBLISHED_AT = { space: "ARCH", parent: "123" };

/** The artefact a review's presses send: one mermaid diagram. */
const REVIEWED = "# Flow\n\n```mermaid\nflowchart LR\n  a --> b\n```\n";

/** The smallest bytes a diagram's check takes as a PNG: the signature and a little more. */
const aPng = () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

/** gitleaks' pass on the artefact's first version, as a finished scan leaves it. */
async function passedScan(docId: string): Promise<void> {
  const version = (await getDocVersion(docId, 1))!;
  secretsVerdict(scanKey(docId, 1, scannedFiles(version)), async () => ({ state: "passed", output: "" }) as CheckOutcome);
  await new Promise((done) => setImmediate(done));
}

/** The header the proxy sets for the signed-in Admin. */
const you = (b: Board) => ({ [PERSON_HEADER]: `person:${b.kept.admin}` });

/** A Jira connection's body, as + Connection sends it: the test adapter plays the tool (AFK-9810). */
const jira = () => ({ tool: "jira", reach: "example.atlassian.net", credential: "service: afk-budget", lapsesAt: "2027-02-03" });

/** A Jira connection of the client's that nothing uses, connected as + Connection connects one. */
async function jiraConnection(clientId: string): Promise<string> {
  return (await connectClient(clientId, { tool: "jira", reach: "example.atlassian.net", credential: { value: "service: afk-budget" }, lapsesAt: "2027-02-03" }, { personId: null })).id;
}

/** A fresh person, as one appears at their first sign-in. */
async function person(b: Board) {
  return await signInPerson({ issuer: "https://budget.example", subject: `person-${b.step}`, name: `Person ${b.step}` });
}

/** A fresh credential on the kept client, its file written as the Credentials card adds one. */
async function credential(b: Board) {
  const clientId = b.kept.client;
  const envVar = `BUDGET_KEY_${b.step}`;
  return await addCredential({
    owner: { clientId },
    ownerName: "Budget client",
    envVar,
    jobs: ["do"],
    content: "budget-not-a-key",
    dir: path.join(/*turbopackIgnore: true*/ CREDENTIALS_DIR, "clients"),
    create: (filePath, change) => createChangingCredential({ owner: { clientId }, envVar, jobs: ["do"], filePath }, change),
    remove: removeCredential,
    end: endCredentialChange,
  });
}

/** A whole-product grant from the first product's client to the first grown product, another client's, as the Reach card gives one. */
const reachBody = (b: Board) => ({ readerProductId: b.grown[0].id, width: "product" as const, documentId: "", productId: b.products[0].id, route: "", edit: false });

/** The actions a hub's pages alone send. */
const HUB = new Set([
  "POST /api/people/grants",
  "POST /api/people/grants#change",
  "DELETE /api/people/grants/[id]",
  "POST /api/sign-in-lock",
  // Naming a Guest before their first sign-in is a hub's alone (AFK-14304).
  "POST /api/teams/[id]/guests",
  "DELETE /api/teams/[id]/guests",
  "DELETE /api/people/pending/[id]",
]);

const ACTIONS: Record<string, ActionBudget> = {
  // New client, with no prefix of its own.
  "POST /api/clients": { status: 201, arrange: async (b) => ({ params: {}, body: { name: `New client ${b.step}`, todoPrefix: "" }, headers: you(b) }) },
  // Keep its products apart, from the Reach card: on and off in turn, so each call writes.
  "PATCH /api/clients/[id]#apart": {
    arrange: async (b) => ({ params: { id: b.kept.client }, body: { productsApart: b.step % 2 === 0 }, headers: you(b) }),
  },
  // The cell picker: a client with no cell moves to one, which releases and wakes cells and moves its sessions.
  "PATCH /api/clients/[id]#cell": {
    arrange: async (b) => ({ params: { id: (await createClient(`Moved client ${b.step}`)).id }, body: { cellId: b.kept.cell }, headers: you(b) }),
  },
  "POST /api/clients/[id]/grants": { arrange: async (b) => ({ params: { id: b.kept.ownClient }, body: reachBody(b), headers: you(b) }) },
  "DELETE /api/clients/[id]/grants/[grant]": {
    arrange: async (b) => {
      const grant = await giveGrant({ ...reachBody(b), ownerClientId: b.kept.ownClient, documentId: null, route: null, givenBy: "Budget Admin" });
      return { params: { id: b.kept.ownClient, grant: grant.id }, headers: you(b) };
    },
  },
  // Held as a file under the suite's secrets directory: this afk is not on OpenBao.
  "POST /api/clients/[id]/delivery-secrets": {
    status: 201,
    arrange: async (b) => ({ params: { id: b.kept.client }, body: { name: `kubeconfig-${b.step}`, content: "apiVersion: v1", replace: false }, headers: you(b) }),
  },
  // A press of Remove on one (AFK-8310): its holders read across every product's targets and tools, then the file goes.
  "DELETE /api/clients/[id]/delivery-secrets/[name]": {
    arrange: async (b) => {
      await writeDeliverySecret(b.kept.client, `gone-${b.step}`, { value: "apiVersion: v1" });
      return { params: { id: b.kept.client, name: `gone-${b.step}` }, headers: you(b) };
    },
  },
  // + Connection's Check (AFK-9810), which stores nothing. Jira's, which the stand-in plays
  // whatever the board holds: a GitHub connection's is the reader App's once one exists (AFK-2650).
  "POST /api/clients/[id]/connections/check": {
    arrange: async (b) => ({ params: { id: b.kept.client }, body: jira(), headers: you(b) }),
  },
  // A client's connections (AFK-9810): + Connection, a Change's new date, and Disconnect of one nothing uses.
  "POST /api/clients/[id]/connections": {
    status: 201,
    arrange: async (b) => ({ params: { id: b.kept.client }, body: jira(), headers: you(b) }),
  },
  "PATCH /api/clients/[id]/connections/[connectionId]": {
    arrange: async (b) => ({ params: { id: b.kept.client, connectionId: await jiraConnection(b.kept.client) }, body: { lapsesAt: "2028-02-03" }, headers: you(b) }),
  },
  "DELETE /api/clients/[id]/connections/[connectionId]": {
    arrange: async (b) => ({ params: { id: b.kept.client, connectionId: await jiraConnection(b.kept.client) }, body: {}, headers: you(b) }),
  },
  // A press of Install on a GitHub row (AFK-2650): a pending binding each call. afk's reader App is a stand-in record, never called.
  "POST /api/clients/[id]/connections/github": {
    arrange: async (b) => {
      await readerAppForBudgets();
      return { params: { id: b.kept.client }, body: { tool: "github", place: "example/fixture-api" }, headers: you(b) };
    },
  },
  // A press of Connect Vercel (AFK-6275): a state each call. afk's integration is a stand-in record, never called.
  "POST /api/clients/[id]/connections/vercel": {
    arrange: async (b) => {
      await vercelIntegrationForBudgets();
      return { params: { id: b.kept.client }, headers: you(b) };
    },
  },
  "POST /api/clients/[id]/credentials": {
    status: 201,
    arrange: async (b) => ({ params: { id: b.kept.client }, body: { envVar: `BUDGET_ADDED_${b.step}`, jobs: ["do"], content: "budget-not-a-key" }, headers: you(b) }),
  },
  "PATCH /api/clients/[id]/credentials/[credentialId]#jobs": {
    arrange: async (b) => ({ params: { id: b.kept.client, credentialId: (await credential(b)).id }, body: { jobs: ["do", "explore"] }, headers: you(b) }),
  },
  "PATCH /api/clients/[id]/credentials/[credentialId]#content": {
    arrange: async (b) => ({ params: { id: b.kept.client, credentialId: (await credential(b)).id }, body: { content: "budget-still-not-a-key" }, headers: you(b) }),
  },
  "DELETE /api/clients/[id]/credentials/[credentialId]": {
    arrange: async (b) => ({ params: { id: b.kept.client, credentialId: (await credential(b)).id }, headers: you(b) }),
  },
  // On a Mac its person writes a new endpoint at once; nothing is sent until the export's tick.
  "POST /api/clients/[id]/siem-export": {
    arrange: async (b) => ({ params: { id: b.kept.client }, body: { endpoint: `https://siem.example/client/${b.step}`, installation: "afk", header: null, credential: null }, headers: you(b) }),
  },
  "POST /api/siem-export": {
    arrange: async (b) => ({ params: {}, body: { endpoint: `https://siem.example/all/${b.step}`, installation: "afk", header: null, credential: null }, headers: you(b) }),
  },
  // On a Mac its person writes a new collector at once; nothing is sent until the metrics' tick.
  "POST /api/metrics-export": {
    arrange: async (b) => ({ params: {}, body: { endpoint: `https://metrics.example/all/${b.step}`, installation: "afk", header: null, credential: null }, headers: you(b) }),
  },
  "POST /api/designs/[id]/shares": { status: 201, arrange: async (b) => ({ params: { id: b.kept.design }, body: { version: 1, days: 30 }, headers: you(b) }) },
  // A send of an artefact's version for review, its diagram and its gitleaks verdict already in hand: the scan's pod is never this process's.
  "POST /api/docs/[id]/reviews": {
    status: 201,
    arrange: async (b) => {
      const doc = b.kept.artefact;
      await passedScan(doc);
      const fences = reviewFences(REVIEWED);
      const pngs = fences.map(aPng);
      return { params: { id: doc }, body: frameSend({ version: 1, how: "link", days: 30, diagrams: fences.map((f, i) => ({ hash: f.hash, bytes: pngs[i].length })) }, pngs), headers: you(b) };
    },
  },
  // A publish of an artefact's newest version (AFK-14487, AFK-14935), sent for review so its pictures are kept, its gitleaks verdict in hand, to Confluence as the stand-in plays it: a new artefact each call, titled apart, as a space refuses a title twice.
  "POST /api/docs/[id]/publish": {
    status: 201,
    arrange: async (b) => {
      const p = b.products[0];
      const title = `Published design ${b.step} ${Math.random().toString(36).slice(2, 8)}`;
      const doc = (await createDoc({ productId: p.id, artefact: true }, title, REVIEWED, "", null, { confluence: JSON.stringify(PUBLISHED_AT) })).id;
      await passedScan(doc);
      await sendForReview({ documentId: doc, version: 1, how: "link", lastsMs: 86_400_000, diagrams: reviewFences(REVIEWED).map((f) => ({ hash: f.hash, bytes: aPng() })), by: null });
      return { params: { id: doc }, body: frameSend({ version: 1, ...PUBLISHED_AT, diagrams: [] }, []), headers: you(b) };
    },
  },
  // A person's Take it in of an edit made in Confluence (AFK-14492), on a new artefact each call: version 1 published, version 2 written, and the refused press that read the page back, with gitleaks' verdict on the version the take writes in hand.
  "POST /api/docs/[id]/confluence-edit": {
    status: 201,
    arrange: async (b) => {
      const p = b.products[0];
      const doc = (await createDoc({ productId: p.id, artefact: true }, `Edited design ${b.step}`, REVIEWED, "", null, { confluence: JSON.stringify(PUBLISHED_AT) })).id;
      const newest = `${REVIEWED}\nA later line.\n`;
      await updateDoc(doc, { content: newest });
      const page = asSent(REVIEWED).replace("# Flow", "# Flow, as edited");
      const claim = (await claimPublish({ documentId: doc, version: 2, place: PUBLISHED_AT, by: null }))!;
      await endPublish(claim.id, { state: "refused", words: "edited", edit: { pageVersion: 2, by: "Someone", at: new Date().toISOString(), base: 1, body: page } });
      const merged = takeIn(REVIEWED, page, newest);
      if (!("text" in merged)) throw new Error("the budget's edit clashes");
      secretsVerdict(scanKey(doc, 3, scannedFiles({ title: `Edited design ${b.step}`, description: "", content: merged.text })), async () => ({ state: "passed", output: "" }) as CheckOutcome);
      await new Promise((done) => setImmediate(done));
      return { params: { id: doc }, body: { pageVersion: 2, decision: "take" }, headers: you(b) };
    },
  },
  "DELETE /api/docs/[id]/reviews/[share]": {
    arrange: async (b) => {
      const review = await sendForReview({ documentId: b.kept.artefact, version: 1, how: "link", lastsMs: 86_400_000, diagrams: [], by: null });
      return { params: { id: b.kept.artefact, share: review.share.id }, headers: you(b) };
    },
  },
  "DELETE /api/designs/[id]/shares/[share]": {
    arrange: async (b) => {
      const share = await createDesignShare(b.kept.design, 1, new Date(Date.now() + 86_400_000).toISOString(), null);
      return { params: { id: b.kept.design, share: share.id }, headers: you(b) };
    },
  },
  // Add someone to a client's people.
  "POST /api/people/grants": {
    arrange: async (b) => ({ params: {}, body: { personId: (await person(b)).id, scope: `client:${b.kept.client}`, role: "member" }, headers: you(b) }),
  },
  // Change role…: the grant it replaces is removed in the same step.
  "POST /api/people/grants#change": {
    arrange: async (b) => {
      const p = await person(b);
      const old = await grantRole({ personId: p.id, scope: { kind: "client", id: b.kept.client }, role: "viewer", by: null });
      return { params: {}, body: { personId: p.id, scope: `client:${b.kept.client}`, role: "member", replaces: old.id }, headers: you(b) };
    },
  },
  "DELETE /api/people/grants/[id]": {
    arrange: async (b) => {
      const grant = await grantRole({ personId: (await person(b)).id, scope: { kind: "client", id: b.kept.client }, role: "member", by: null });
      return { params: { id: grant.id }, headers: you(b) };
    },
  },
  // Always held on a hub, so the last ask is withdrawn first: one waiting refuses the next.
  "POST /api/sign-in-lock": {
    status: 202,
    arrange: async (b) => {
      for (const h of await openHeldSettings()) if (h.what === "provider_only") await settleHeldSetting(h.id, "withdrawn", null, null);
      return { params: {}, body: { on: true }, headers: you(b) };
    },
  },
  // A new number each call, from 3 months up, so each one writes.
  "POST /api/record-retention": { arrange: async (b) => ({ params: {}, body: { months: 3 + (b.step % 117) }, headers: you(b) }) },
  // Not exempt: it only makes the manifest and keeps its state in memory. GitHub is the browser's to reach, by the form it posts.
  "POST /api/git-of-record/github/manifest": { arrange: async (b) => ({ params: {}, body: { origin: "https://afk.example" }, headers: you(b) }) },
  // The reader App's (AFK-2650), measured as the landing App's is, before any reader App exists: a measure of Install may have made one.
  "POST /api/git-of-record/github-reader/manifest": {
    arrange: async (b) => {
      rmSync(READER_APP_PATH, { force: true });
      return { params: {}, body: { origin: "https://afk.example" }, headers: you(b) };
    },
  },
  // The fixture writer App's (AFK-9602): the budget's board leases no proof's steps, so it is refused before any manifest is made.
  "POST /api/git-of-record/github-fixture-writer/manifest": {
    status: 409,
    arrange: async (b) => ({ params: {}, body: { origin: "https://afk.example", organization: "fixture" }, headers: you(b) }),
  },
  // The Vercel card's Save (AFK-6275): written over each call, with no installation to read.
  "POST /api/vercel/integration": {
    status: 201,
    arrange: async (b) => ({ params: {}, body: { slug: `afk-budget-${b.step}`, clientId: "oac_budget", clientSecret: "budget-not-a-secret" }, headers: you(b) }),
  },
  // Another host (AFK-2635): a new entry each call, its repo a new path, so each one writes.
  // A deploy key's Confirm this key (AFK-9811): its host on this machine shows no key, so one scan, then the refusal, and nothing is pinned.
  "POST /api/clients/[id]/connections/[connectionId]/host-key": {
    status: 409,
    arrange: async (b) => ({
      params: { id: b.kept.client, connectionId: await deployKeyConnection(b.kept.client, b.step) },
      body: { line: "127.0.0.1 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIQ0YnVkZ2V0LW5vdC1hLWhvc3Qta2V5LTAwMDAw" },
      headers: you(b),
    }),
  },
  // Give to a client… on an installation of afk's App (AFK-9812): the budget's board has no App, so it is refused before GitHub is asked.
  "POST /api/git-of-record/github/give": {
    status: 409,
    arrange: async (b) => ({ params: {}, body: { installationId: 9812, clientId: b.kept.client }, headers: you(b) }),
  },
  // Land through it (AFK-9812): the client holds no installation of afk's App here, so it is refused before anything is written.
  "POST /api/clients/[id]/connections/[connectionId]/land": {
    status: 409,
    arrange: async (b) => ({ params: { id: b.kept.client, connectionId: "no-such-installation" }, body: { productId: b.products[0].id, repo: "app" }, headers: you(b) }),
  },
  // A client's teams (AFK-14294): Add a team, and each press on a team's record, on a team made afresh for each call.
  "POST /api/clients/[id]/teams": {
    status: 201,
    arrange: async (b) => ({ params: { id: b.kept.teams }, body: { name: `Team ${b.step}`, holderId: null, people: [{ name: "Dev Patel", role: "Tech lead" }] }, headers: you(b) }),
  },
  // Don't add it… on a proposed team (AFK-14771), a proposal made afresh for each call.
  "POST /api/clients/[id]/team-proposals/[proposal]/decline": {
    arrange: async (b) => {
      const [p] = await proposeTeamDrafts([{ clientId: b.kept.teams, sessionId: `budget-${b.step}`, todoId: null, productId: null, draft: { name: `Proposed ${b.step}`, people: [], holder: null, source: { where: "a budget's row", doc: null } } }]);
      return { params: { id: b.kept.teams, proposal: p.id }, body: { reason: "Not a team we wait on." }, headers: you(b) };
    },
  },
  "PATCH /api/teams/[id]": {
    arrange: async (b) => ({ params: { id: (await budgetTeam(b)).id }, body: { name: `Renamed ${b.step}`, people: [{ name: "Hannah Webb", role: "Product owner" }], nextConversationAt: "2027-01-07T10:00:00.000Z" }, headers: you(b) }),
  },
  "DELETE /api/teams/[id]": { arrange: async (b) => ({ params: { id: (await budgetTeam(b)).id }, headers: you(b) }) },
  "POST /api/teams/[id]/notes": {
    status: 201,
    arrange: async (b) => ({ params: { id: (await budgetTeam(b)).id }, body: { text: "Prefers requests batched." }, headers: you(b) }),
  },
  "PUT /api/teams/[id]/holder": { arrange: async (b) => ({ params: { id: (await budgetTeam(b)).id }, body: { holderId: null }, headers: you(b) }) },
  // Tie a product…: an unmanaged product of the client's, made with a team of its own, moves onto this one.
  "POST /api/teams/[id]/products": {
    arrange: async (b) => {
      const product = await createProduct(`Budget unmanaged ${b.step}`, { clientId: b.kept.teams, managed: false });
      return { params: { id: (await budgetTeam(b)).id }, body: { productIds: [product.id] }, headers: you(b) };
    },
  },
  // A team's Inbox item (AFK-14296): Mark raised… on two of a team's requests at a meeting, which makes a
  // conversation, and Record an answer… in full, which closes one and makes another; each on a team made afresh.
  "POST /api/teams/[id]/raises": {
    arrange: async (b) => {
      const { team, requests } = await budgetRequests(b, 2);
      return { params: { id: team.id }, body: { requests: requests.map((r) => r.id), at: new Date().toISOString(), how: "meeting" }, headers: you(b) };
    },
  },
  "POST /api/teams/[id]/answers": {
    status: 201,
    arrange: async (b) => {
      const { team, requests } = await budgetRequests(b, 1);
      return { params: { id: team.id }, body: { request: requests[0].id, words: "Yes, up to two cards.", saidBy: "Hannah Webb", at: new Date().toISOString(), how: "teams", fullness: "full" }, headers: you(b) };
    },
  },
  // File a conversation… (AFK-14297): a meeting's transcript pasted on a team with an open request, kept
  // under the client's conversations/ and filed, its reader started; and Read it again on one filed with
  // no reader, as one whose reader ended without recording reads.
  "POST /api/teams/[id]/conversations": {
    status: 201,
    arrange: async (b) => {
      const { team } = await budgetRequests(b, 1);
      return { params: { id: team.id }, body: { at: new Date().toISOString(), how: "meeting", teams: [team.id], title: "Weekly sync", text: "Hannah Webb: Yes, a refund can go to two cards." }, headers: you(b) };
    },
  },
  "POST /api/teams/[id]/conversations/[conversation]/read": {
    arrange: async (b) => {
      const team = await budgetTeam(b);
      const doc = await createDoc({ clientId: b.kept.teams }, `Budget transcript ${b.step}`, "Hannah Webb: Not yet.", "conversations");
      const filed = await fileConversation({ clientId: b.kept.teams, at: new Date().toISOString(), how: "meeting", title: null, transcriptDocId: doc.id, teamIds: [team.id], by: null });
      if (!("id" in filed)) throw new Error("The budget's team went before its conversation was filed.");
      return { params: { id: team.id, conversation: filed.id }, headers: you(b) };
    },
  },
  // Guest (AFK-14304): a Guest seat on a team's person row for someone not in afk yet, taking one back there, and taking one back from People.
  "POST /api/teams/[id]/guests": {
    arrange: async (b) => ({ params: { id: (await budgetTeam(b, true)).id }, body: { rowName: "Lucy Green", pending: { name: "Lucy Green", email: `lucy.${b.step}@budget.example` } }, headers: you(b) }),
  },
  "DELETE /api/teams/[id]/guests": {
    arrange: async (b) => {
      const entry = await budgetPending(b);
      return { params: { id: entry.teamId }, body: { pendingId: entry.id }, headers: you(b) };
    },
  },
  "DELETE /api/people/pending/[id]": { arrange: async (b) => ({ params: { id: (await budgetPending(b)).id }, headers: you(b) }) },
  // Give to a client… (AFK-9811): a connection Another host's move found no client for, its key moved to the client's path.
  "POST /api/connections/[connectionId]/give": {
    arrange: async (b) => ({ params: { connectionId: await unclaimedConnection(b.step) }, body: { clientId: b.kept.client }, headers: you(b) }),
  },
};

/** A team of the kept client's with `n` open requests on a product of the client's, which a piece of work there needs (AFK-14296). */
async function budgetRequests(b: Board, n: number) {
  const team = await budgetTeam(b);
  b.kept.teamsShop ??= (await createProduct("Budget teams' shop", { clientId: b.kept.teams })).id;
  const work = await createTodo(b.kept.teamsShop, `Budget work ${b.step}`, BY_HUMAN, "");
  const requests = [];
  for (let i = 0; i < n; i++) {
    const request = { teamId: team.id, kind: "know" as const, need: "Whether a refund can go to two cards.", why: "The work needs it.", known: [], neededBy: null, about: null, linkedTodoId: null, closed: null };
    requests.push((await fileHold({ productId: b.kept.teamsShop, hold: "request", title: `Budget request ${b.step}.${i}`, body: "", action: null, check: null, request, filedBy: { creator: "agent", sessionId: null }, forTodos: [work.ref] })).hold);
  }
  return { team, requests };
}

/** A team of the kept client's, made afresh for one call (AFK-14294), with Lucy Green among its people where asked. */
function budgetTeam(b: Board, withPeople = false) {
  return createTeam({ clientId: b.kept.teams, name: `Budget team ${b.step}-${Math.random().toString(36).slice(2, 8)}`, people: withPeople ? [{ name: "Lucy Green", role: "Content lead" }] : [], holderPersonId: null, productIds: [], by: null });
}

/** One of a fresh team's people named before their first sign-in, as Give a Guest seat… names them (AFK-14304). */
async function budgetPending(b: Board) {
  const team = await budgetTeam(b, true);
  const entry = await namePendingGuest({ clientId: b.kept.teams, teamId: team.id, asHolder: false, rowName: "Lucy Green", name: "Lucy Green", email: `lucy.${b.step}@budget.example`, by: null, expiresAt: pendingExpiry() });
  if (!entry) throw new Error("The budget's team went before its Guest was named.");
  return entry;
}

/** A deploy key's connection of the client's, on a host on this machine with no SSH server, written as the move writes one (AFK-9811). */
async function deployKeyConnection(clientId: string, step: number): Promise<string> {
  const id = movedId("budget-key", String(step), clientId);
  const credentialRef = await writeConnectionCredential(clientId, id, { privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nbudget\n-----END OPENSSH PRIVATE KEY-----" });
  await putMoved([{ connection: { id, clientId, tool: "git", reach: "ssh://127.0.0.1:9", identity: { kind: "key", name: "127.0.0.1" }, credentialRef, lapsesAt: null, hostKey: null, fixture: true }, uses: [] }]);
  return id;
}

/** A connection of no client's, naming a repo no product holds, as Another host's move leaves one (AFK-9811). */
async function unclaimedConnection(step: number): Promise<string> {
  const id = movedId("budget-unclaimed", String(step));
  const credentialRef = await writeConnectionCredential(UNCLAIMED, id, { user: "", token: "budget-not-a-token" });
  await putMoved([
    {
      connection: { id, clientId: null, tool: "git", reach: "https://git.example.com", identity: { kind: "unnamed", name: "git.example.com" }, credentialRef, lapsesAt: null, hostKey: null, fixture: false },
      uses: [{ id: movedId("budget-unclaimed", String(step), "*"), productId: null, purpose: "land", scope: `https://git.example.com/budget/held-${step}` }],
    },
  ]);
  return id;
}

/** clients' actions (AFK-3676): a role grant and *Roles from ⟨provider⟩ only* run on a hub, where `onHub()` reads `AFK_HUB`; the rest on a Mac, as the board does. */
export const CLIENT_ACTIONS: Record<string, ActionBudget> = Object.fromEntries(
  Object.entries(ACTIONS).map(([key, budget]): [string, ActionBudget] => [key, HUB.has(key) && !isExempt(budget) ? { ...budget, env: { AFK_HUB: "1" } } : budget]),
);

/** A reader App's record for a measure that needs one to exist: no key GitHub would take, since nothing calls GitHub. */
export async function readerAppForBudgets(): Promise<void> {
  if (readReaderApp()) return;
  await writeReaderApp({
    appId: 1,
    slug: "afk-reader-budget",
    name: "afk-reader-budget",
    htmlUrl: "https://github.com/apps/afk-reader-budget",
    clientId: "Iv1.budget",
    clientSecret: "budget-not-a-secret",
    owner: null,
    pem: "budget-not-a-key",
    createdAt: new Date(0).toISOString(),
  });
}

/** afk's Vercel integration for a measure that needs one: no secret Vercel would take, since nothing calls Vercel. */
export async function vercelIntegrationForBudgets(): Promise<void> {
  if (readVercelIntegration()) return;
  await writeVercelIntegration({ slug: "afk-budget", clientId: "oac_budget", clientSecret: "budget-not-a-secret", createdAt: new Date(0).toISOString() });
}
