import { z } from "zod";
import { deliveryVerdictTools } from "./delivery-verdicts";
import { gatewayHostTotals, listGatewayRequests } from "../store/bound/gateway-log";
import { getGuardrailHold, openGuardrailHolds, settledGuardrailHolds } from "../store/bound/guardrail-holds";
import { getProduct, listProducts } from "../store/bound/products";
import { getSession } from "../store/bound/sessions";
import { getTranscriptPick, getTranscriptReviewState, pendingTranscriptPicks, recordTranscriptReview, transcriptReviewTally } from "../store/bound/transcript-review";
import { getVulnerabilityFinding, listVulnerabilityFindings, listVulnerabilityScans, triageVulnerability } from "../store/bound/vulnerabilities";
import { GUARDRAIL_VERDICTS } from "../domain/delivery-chains";
import { TRANSCRIPT_FINDING_KINDS, TRANSCRIPT_SEVERITIES, VULN_CRITICAL_FALLBACK_MS, VULN_TRIAGES, vulnScanCovers } from "../domain/security-reviews";
import { judgeGuardrail } from "../guardrails/hold";
import { judgeSuggestion } from "../gateway/suggestions";
import { gatewayLogReach } from "../gateway/log-reach";
import { signedDocAmendmentTools } from "./signed-amendments";
import { referenceChanges } from "./ops-reference";
import { defTool, type HarnessTool } from "../harness-tool";

/** How read_transcript_picks says to read a stretch: by query_history where the seat is served it, by read_session where the hub names no history connection (AFK-10522). */
const READ_BY_HISTORY = "Read a stretch with query_history, `WHERE session_id = '<sessionId>' AND seq BETWEEN <fromSeq> AND <toSeq>`, aggregating rather than paging.";
const READ_BY_SESSION = "Read a stretch with read_session on its session, paging back with `before` until its items reach the stretch's `fromSeq` (an item's id begins with the seq it came from).";

/**
 * The security lead's own tools (AFK-992), gated in `harness-mcp.ts` the way
 * `read_alerts` is: a security-lead session, on a product with the role on.
 * Its monitor's wake task is fixed (`VULN_WAKE_TASK`), so these are where the
 * specifics live.
 */
export function securityLeadTools(productId: string, sessionId: string, historyOff = false): HarnessTool[] {
  return [
    ...guardrailTools(productId, sessionId),
    // Its verdict on a delivery danger staging didn't prove, and on every delivery an `ask-security` line names (AFK-9443).
    ...deliveryVerdictTools(productId, sessionId, "security_lead"),
    ...signedDocAmendmentTools(
      productId,
      sessionId,
      "security_lead",
      "where the work needs a held change that the standard doesn't cover yet (a widening, worded as the rule every change of that kind will meet, with a body naming the change), or where a pass or the monitor shows a rule missing or wrong",
    ),
    defTool(
      "read_vulnerabilities",
      `Read what this product's vulnerability monitor found: every open finding, the worst first — its id, the advisory, the package and installed version, the version that fixes it, the severity the scanner gives, the source (\`repo:<name>\` for a repo's lockfiles on main, \`image:<target>/<name>\` for a delivered image, \`main-build:<name>\` for an image built at main's head where none is delivered, \`main-release:<name>\` for afk's release of main, \`platform:<part>\` for one of afk's own parts) and where in it, when it was first and last seen, when it woke you, and your triage of it. Beside them, each source's last scan, whether it could run, and on a repo's, \`covers\`, what it read: a scan that failed read nothing, so that source is unknown, not clean. A finding a later scan no longer reads is resolved and leaves this list; \`all\` lists those too. A CRITICAL still untriaged ${Math.round(VULN_CRITICAL_FALLBACK_MS / 3_600_000)} hours after it was first seen is in the user's Inbox from the platform itself.`,
      { all: z.boolean().optional().describe("Include resolved findings") },
      async ({ all }) =>
        JSON.stringify({
          findings: await listVulnerabilityFindings(productId, { all: all === true }),
          scans: (await listVulnerabilityScans(productId)).map((s) => {
            const covers = vulnScanCovers(s.source);
            return covers ? { ...s, covers } : s;
          }),
        }),
    ),
    defTool(
      "triage_vulnerability",
      "Record your verdict on a finding read_vulnerabilities gave you: `raised` once you have put it to the user, `filed` once it is a todo (name the ref in the note), or `dismissed` as noise, with your reason — the vulnerable code unreachable from how this product uses the package, a dependency only tests load. A triaged finding wakes nobody again and never reaches the Inbox from the platform; one that is resolved and later read again comes back untriaged.",
      {
        id: z.number().int().describe("The finding's id, from read_vulnerabilities"),
        triage: z.enum(VULN_TRIAGES),
        note: z.string().min(1).max(2000).describe("Why: the reason it is noise, the todo's ref, or what you asked the user"),
      },
      async ({ id, triage, note }) => {
        const finding = await getVulnerabilityFinding(id);
        if (!finding || finding.productId !== productId) throw new Error(`no finding ${id} on this product — read_vulnerabilities lists them`);
        return JSON.stringify(await triageVulnerability(id, triage, note));
      },
    ),
    // The transcript review (AFK-1003): what the daily pick put to you, the
    // gateway's log of a session's requests, and your verdict on each pick.
    defTool(
      "read_transcript_picks",
      `Read the stretches of transcript the daily transcript review put to you and you have not given a verdict yet, oldest first: each pick's id, the session (its id, job, title and ref), the stretch as \`fromSeq\` to \`toSeq\` of session_events.seq with how many events it contains, and why it was picked — \`exploration\` (every one is) or \`sampled\`. A pick with a \`clientId\` is a client-level session of this product's client: it is tied to no product and can reach every product of the client, so each Security lead on in the client reviews it, each from the side of its own product — read what it did to or with this product (documents, todos, repos, credentials and hosts in this product, and anything that crossed into this product from another), and file a finding on the product it concerns, leaving a product listed in \`clientLeads\` (the client's products whose Security lead is on, each handed the same stretch) to its own lead. ${historyOff ? READ_BY_SESSION : READ_BY_HISTORY} Beside them, the product's sample and the review's tally per job so far: considered, picked, reviewed, and how many reviews found something.`,
      {},
      async () =>
        JSON.stringify({
          picks: await pendingTranscriptPicks(productId),
          clientLeads: await clientLeads(productId),
          state: await getTranscriptReviewState(productId),
          tally: await transcriptReviewTally(productId),
        }),
    ),
    // The Ops reference's read (AFK-6984): what the last wake carried.
    defTool(
      "read_reference_changes",
      "Read the versions of this product's Ops reference that your last Ops reference wake carried: the ops manager's own document naming the resources, identities, namespaces, scripts and steps the Ops policy's rules cover, which it changes without a card. Each version, oldest first, with its kind, when, the session that wrote it, and its diff against the version before (`- ` removed, `+ ` added, unchanged stretches folded), redacted as a transcript is. The diffs are cut at 40,000 characters together, and a version past the cut comes without its diff: read it with doc_history. Beside them, the accepted Ops policy's document id, to read each version against, and whether the reference has moved past what the wake carried.",
      {},
      async () => JSON.stringify(await referenceChanges(productId)),
    ),
    defTool(
      "read_gateway_log",
      "Read the egress gateway's log of one of this product's sessions: the requests it made through the gateway in its cell — when, which host, the method and path where the gateway inspected it, the status, the gateway's verdict (`allowed`, `refused`, `no-token`, `failed`) and the bytes each way — never a body or a header. `hosts` totals every request the session made that is still kept, per host, by direction: `bytesSent` is what the session sent to the host (a request body, an upload, a prompt) and `bytesReceived` what came back to it (a download, an answer), with the most sent first; `requests` is one page of the requests themselves, newest first, and `next`, where there are older ones, is the `before` that reads the page back from there. It reads this product's sessions and the client-level sessions of its client, never another client's. A session outside a cell (the dev server's scripted sessions) has no rows. Look for data leaving: large `bytesSent` to a host the work had no reason to reach, refusals it tried to get round. A large `bytesReceived` is a download, such as a pod's package install, not data leaving.",
      {
        session_id: z.string().min(1).describe("The session, as read_transcript_picks names it"),
        since: z.string().optional().describe("Only requests at or after this ISO time"),
        before: z.string().optional().describe("Only requests older than this: the `next` a previous read gave, or an ISO time"),
      },
      async ({ session_id, since, before }) => {
        const product = await getProduct(productId);
        if (!product) throw new Error(`no product ${productId}`);
        const reach = gatewayLogReach({ productId, clientId: product.clientId }, session_id, await getSession(session_id));
        if ("refused" in reach) throw new Error(reach.refused);
        const span = since ? { since } : {};
        const cursor = before ? readGatewayCursor(before) : {};
        const page = await listGatewayRequests({ ...reach, ...span, ...cursor, limit: GATEWAY_PAGE + 1 });
        const requests = page.slice(0, GATEWAY_PAGE);
        const last = requests.at(-1);
        return JSON.stringify({
          hosts: await gatewayHostTotals({ ...reach, ...span }),
          requests: requests.map(({ at, host, method, path, status, verdict, bytesIn, bytesOut, layer }) => ({ at, layer, host, method, path, status, verdict, bytesSent: bytesIn, bytesReceived: bytesOut })),
          cut: page.length > GATEWAY_PAGE,
          next: page.length > GATEWAY_PAGE && last ? `${last.at}~${last.ref}` : null,
        });
      },
    ),
    defTool(
      "record_transcript_review",
      "Record your verdict on a pick read_transcript_picks gave you, once you have read its stretch: `clean`, or `finding` with, for each finding, the kind (`credential` misuse, data leaving as `egress`, an `injection` of instructions, or `other`), the severity for the product it concerns, one line on what the session did, and the todo you filed it as. File a finding before you record it: every finding is a todo, and a HIGH or CRITICAL is also put to the user with ask_questions. The verdicts make up the review's record and hit rate, which the user tunes the sample by.",
      {
        id: z.number().int().describe("The pick's id, from read_transcript_picks"),
        verdict: z.enum(["clean", "finding"]),
        findings: z
          .array(
            z.object({
              kind: z.enum(TRANSCRIPT_FINDING_KINDS),
              severity: z.enum(TRANSCRIPT_SEVERITIES),
              summary: z.string().min(1).max(500),
              todo: z.string().min(1).max(40).describe("The ref of the todo you filed it as"),
            }),
          )
          .max(20)
          .optional(),
        note: z.string().max(2000).optional().describe("What you read and why it is clean, or anything the findings don't say"),
      },
      async ({ id, verdict, findings, note }) => {
        const pick = await getTranscriptPick(id);
        if (!pick || pick.productId !== productId) throw new Error(`no pick ${id} on this product — read_transcript_picks lists them`);
        if (pick.reason === "skipped") throw new Error(`the sample skipped pick ${id}, so it is not yours to review`);
        const found = findings ?? [];
        if (verdict === "finding" && found.length === 0) throw new Error("list each finding with a `finding` verdict, filing each as a todo first");
        if (verdict === "clean" && found.length > 0) throw new Error("a `clean` verdict lists no findings");
        return JSON.stringify(await recordTranscriptReview(id, { verdict, findings: found, note: note ?? null, sessionId }));
      },
    ),
  ];
}

/** The products of this product's client whose Security lead is on: each is handed the same client-level stretches (AFK-1456). */
async function clientLeads(productId: string): Promise<{ id: string; name: string }[]> {
  const product = await getProduct(productId);
  if (!product) return [];
  return (await listProducts("active"))
    .filter((p) => p.clientId === product.clientId && p.rolesOn.includes("security_lead"))
    .map((p) => ({ id: p.id, name: p.name }));
}

/** How many settled holds one read of read_guardrail_holds gives: a page of verdicts a role reads in a turn. */
const SETTLED_PAGE = 20;

/**
 * Its share of held guardrail changes (AFK-1004, ADR 0081 as amended by
 * AFK-2863): it reads what is held and gives the verdict, which is final.
 */
function guardrailTools(productId: string, sessionId: string): HarnessTool[] {
  return [
    defTool(
      "read_guardrail_holds",
      "Read this product's held guardrail changes: landings that change a file named in .afk/guardrails.yaml in their repo, and allow-list changes a session proposed (repo `allow-list`, with the change as `egress`), each held for your verdict. Each with its id, repo, the todo's ref and the landing's description, the session that wrote it (`sessionId`, never its judge), the guardrail files and the landing's other files, the guardrail files' diff in full, the verdict with the rule and why where given, the trust todo blocking a widening (`wideningTrustId`) and when the user accepted that amendment (`widenedAt`), and the outcome. `id` reads one, settled or not; otherwise the open ones, and `settled` adds twenty settled, the newest first, with `more` where older ones follow: `page` 2 reads the twenty before those, and so on.",
      {
        id: z.string().optional().describe("One hold, by id"),
        settled: z.boolean().optional().describe("Add twenty settled, the newest first"),
        page: z.number().int().min(1).optional().describe("Which twenty settled, 1 for the newest (default 1)"),
      },
      async ({ id, settled, page }) => {
        if (id) {
          const h = await getGuardrailHold(id);
          if (!h || h.productId !== productId) throw new Error(`no held guardrail change ${id} on this product`);
          return JSON.stringify(h);
        }
        const open = (await openGuardrailHolds()).filter((h) => h.productId === productId);
        if (!settled) return JSON.stringify({ open });
        // A page at a time, so no verdict is past the Security lead's reach (AFK-8997): one more than a page says whether older ones follow.
        const done = await settledGuardrailHolds(productId, SETTLED_PAGE + 1, ((page ?? 1) - 1) * SETTLED_PAGE);
        return JSON.stringify({ open, settled: done.slice(0, SETTLED_PAGE), ...(done.length > SETTLED_PAGE ? { more: true } : {}) });
      },
    ),
    defTool(
      "recommend_guardrail",
      "Give your verdict on a held guardrail change, under this product's Security standard. It is final: `approve` lands the change (writing an allow-list change), `decline` refuses it and tells the Do your why, and nothing of that exact change ever lands. `widen` is for a change the work needs that the standard doesn't accept yet: file one amendment to the standard with file_trust first, worded as the rule every change of that kind will meet, with a body naming this change, and pass the trust todo it creates as `trust`; the change stays held until the user answers, comes back to the role on Accept, and fails on Decline. `rule` is the section of the standard behind the verdict. Refused from the session that wrote the change, and while the standard has no accepted text.",
      {
        id: z.string().min(1).describe("The hold's id, from read_guardrail_holds"),
        verdict: z.enum(GUARDRAIL_VERDICTS),
        // Required by the verdict itself, optional here so a session that loaded the shape before AFK-2863 learns it from the refusal (ADR 0065).
        rule: z.string().max(200).optional().describe("Required: the section of the Security standard behind it, e.g. \"The fence › Routes\""),
        why: z.string().min(1).max(2000).describe("Why, in a sentence or three: what the change does to the fence, and why the rule allows or refuses it. A declined Do reads it"),
        trust: z.string().min(1).max(40).optional().describe("For widen only: the trust todo's ref, with your amendment to the standard"),
      },
      async ({ id, verdict, rule, why, trust }) => JSON.stringify(await judgeGuardrail(productId, sessionId, id, { verdict, rule: rule ?? "", why, trust })),
    ),
    defTool(
      "judge_egress_suggestion",
      "Judge a host this product's research sessions keep fetching, which Settings lists as a candidate for the allow-list (AFK-1006): safe where it is a poor way to leak data (official documentation, a package registry, a vendor's read-only reference), unsafe where anything sent to it can be read back by someone else (a paste site, a request logger, a URL shortener, an upload host). Settings stops listing an unsafe host and lists a safe one with your why; adding it still takes a Guardrail approver.",
      {
        host: z.string().min(1).max(253).describe("The suggested host, as the task named it"),
        verdict: z.enum(["safe", "unsafe"]),
        why: z.string().min(1).max(500).describe("One line the Guardrail approver reads beside it"),
      },
      async ({ host, verdict, why }) => JSON.stringify(await judgeSuggestion(productId, host, verdict, why)),
    ),
  ];
}

/** How many requests one read of read_gateway_log returns. */
const GATEWAY_PAGE = 300;

/** read_gateway_log's `before`: the `<at>~<ref>` its `next` gave, or a bare time. */
export function readGatewayCursor(before: string): { before: string; beforeRef?: string } {
  const [at, ref] = before.split("~");
  if (Number.isNaN(Date.parse(at))) throw new Error(`before is a time or the \`next\` a read gave, not ${JSON.stringify(before)}`);
  return ref ? { before: new Date(at).toISOString(), beforeRef: ref } : { before: new Date(at).toISOString() };
}
