import type { AuditRow } from "./audit";
import { moverWords } from "./mover-words";
import { criteriaMapLines } from "./criteria-map";
import type { ChangeRecord, RecordChange, RecordDelivery, RecordReading, RecordVerifyRound } from "./change-record";

/**
 * The record of changes as one page an auditor reads without afk
 * (AFK-3776): no script, no link back into afk, nothing fetched, and it
 * prints. Every value is escaped, since todo bodies, proofs and findings are
 * agents' words, and its Content-Security-Policy forbids scripts and any
 * request, so nothing in it can run or reach out even where escaping missed.
 */

const esc = (v: unknown): string =>
  (v === null || v === undefined ? "" : String(v)).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** A time as an auditor reads it, in UTC whatever the reader's zone: "2026-10-30 14:05 UTC". */
const at = (iso: string | null): string => (iso ? `${esc(iso.slice(0, 10))} ${esc(iso.slice(11, 16))} UTC` : "—");

/** A commit as its seven-character short hash, the whole hash in its title. */
const short = (sha: string) => `<code title="${esc(sha)}">${esc(sha.slice(0, 7))}</code>`;

/** "1 change", "2 changes". */
const count = (n: number, noun: string) => `${esc(n)} ${noun}${n === 1 ? "" : "s"}`;

export const CHANGE_RECORD_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

const STYLE = `
body{font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;color:#111;margin:2rem auto;max-width:60rem;padding:0 1rem}
h1{font-size:1.5rem;margin:0 0 .25rem}h2{font-size:1.15rem;margin:2rem 0 .5rem;border-top:2px solid #111;padding-top:.75rem}
h3{font-size:.95rem;margin:1rem 0 .25rem}
table{border-collapse:collapse;width:100%;margin:.25rem 0}th,td{border:1px solid #ccc;padding:.25rem .5rem;text-align:left;vertical-align:top;overflow-wrap:anywhere}
th{background:#f3f3f3;font-weight:600}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f7f7f7;padding:.5rem;margin:.25rem 0;font:12px/1.4 ui-monospace,monospace}
.meta{color:#555}.mark{display:inline-block;border:1px solid #555;border-radius:3px;padding:0 .35rem;margin-right:.35rem;font-size:12px}
.none{color:#555;font-style:italic}ul{margin:.25rem 0;padding-left:1.25rem}
@media print{h2{break-before:page}body{margin:0}}
`;

function decisions(rows: AuditRow[]): string {
  if (rows.length === 0) return `<p class="none">No decision by a person is recorded on it.</p>`;
  return `<table><thead><tr><th>When</th><th>Who</th><th>As</th><th>What</th><th>Policy, as signed</th></tr></thead><tbody>${rows
    .map(
      (r) =>
        `<tr><td>${at(r.at)}</td><td>${esc(r.who)}</td><td>${esc(r.as)}<br><span class="meta">${esc(r.source)}</span></td><td>${esc(r.what)}</td><td>${r.policy ? `${esc(r.policy)}<br><span class="meta">accepted ${at(r.policyAcceptedAt)}</span>` : "—"}</td></tr>`,
    )
    .join("")}</tbody></table>`;
}

function round(v: RecordVerifyRound, passed: string | null): string {
  const findings = v.findings.length
    ? `<ul>${v.findings.map((f) => `<li><b>${esc(f.id)}</b> (${esc(f.severity)}, ${esc(f.kind)}) ${esc(f.title ?? "")} — ${esc(f.why)} <span class="meta">at ${esc(f.where)}</span></li>`).join("")}</ul>`
    : `<p class="none">No findings.</p>`;
  return `<h3>Round ${esc(v.round)}: ${esc(v.state)}${v.id === passed ? " — the pass its landing went through on" : ""}</h3>
<p class="meta">Head ${short(v.headSha)} · ended ${at(v.endedAt)} · Verify session ${esc(v.sessionId ?? "—")}</p>
<p>The Do's proof:</p><pre>${esc(v.proof)}</pre>${v.criteria?.length ? `<p>Its criteria map:</p><pre>${esc(criteriaMapLines(v.criteria).join("\n"))}</pre>` : ""}${findings}${v.note ? `<p>Its note:</p><pre>${esc(v.note)}</pre>` : ""}`;
}

function delivery(d: RecordDelivery): string {
  const how = d.by === "install" ? "Install now, on this board" : d.by === "pin" ? "at its pin" : "its own repo";
  const evidence = d.evidence.length
    ? `<ul>${d.evidence.map((e) => `<li>${e.met ? "met" : "not met"}: ${esc(e.label)}${e.override ? ` <b>— overridden by ${esc(e.override.by)} at ${at(e.override.at)}: ${esc(e.override.reason)}</b>` : ""}</li>`).join("")}</ul>`
    : `<p class="none">Its chain step read no gates.</p>`;
  const rv = d.releaseVerify;
  const release = rv
    ? `<p>Release Verify ${esc(rv.id)}: <b>${esc(rv.state)}</b>, ended ${at(rv.endedAt)}, session ${esc(rv.sessionId ?? "—")}; read ${rv.ranges
        .map((r) => `${esc(r.repo)} ${short(r.from)}..${short(r.to)} (${count(r.commits, "commit")})`)
        .join(", ")}${rv.findings.length ? `, with ${count(rv.findings.length, "finding")}${rv.fixTodos.length ? ` filed as ${esc(rv.fixTodos.join(", "))}` : ""}` : ""}.</p>${rv.note ? `<pre>${esc(rv.note)}</pre>` : ""}`
    : `<p class="none">No release Verify read a range ending at this version.</p>`;
  return `<h3>${esc(d.target)}: delivered ${at(d.deliveredAt)}</h3>
<table><tbody>
<tr><th>Delivery</th><td>${esc(d.id ?? "—")} · version ${short(d.version)} · carried by ${how}</td></tr>
<tr><th>Asked by</th><td>${esc(moverWords({ ...d, accepter: d.acceptedBy }))} · session ${esc(d.sessionId ?? "—")}</td></tr>
<tr><th>What</th><td>${esc(d.what ?? "—")}</td></tr>
<tr><th>Judged</th><td>${esc(d.judgement ?? "—")}</td></tr>
<tr><th>Confirmed</th><td>${at(d.confirmedAt)}${d.acceptedAt ? ` · ${esc(d.acceptedBy || "a person")} approved it in the Inbox ${at(d.acceptedAt)}` : ""}</td></tr>
</tbody></table>
<p>Its chain step's evidence:</p>${evidence}${release}`;
}

/** One change's section of the page, which the build writes one at a time (AFK-5444). */
export function changeHtml(c: RecordChange): string {
  const t = c.todo;
  const marks = [c.landedInMonth ? "landed in the month" : "", c.deliveredInMonth ? "delivered in the month" : ""].filter(Boolean);
  return `<section>
<h2>${esc(c.ref)}${t ? ` · ${esc(t.title)}` : ""}</h2>
<p>${marks.map((m) => `<span class="mark">${esc(m)}</span>`).join("")}<span class="meta">${esc(c.repo)} · landed ${at(c.landing.landedAt)} as ${short(c.landing.landedSha)}</span></p>
<h3>The todo</h3>
${t ? `<p class="meta">Filed ${at(t.filedAt)}${t.creator ? ` by ${t.creator === "human" ? "a person" : "an agent"}` : ""} · ${esc(t.state)}${t.outcome ? `, ${esc(t.outcome)}` : ""}${t.closedAt ? ` ${at(t.closedAt)}` : ""}</p><pre>${esc(t.body)}</pre>` : `<p class="none">No todo carries ${esc(c.ref)}.</p>`}
<h3>Decisions on it</h3>
${decisions(c.decisions)}
<h3>The policy in force when it landed</h3>
${c.licensedBy ? `<p>${esc(c.licensedBy.title ?? "Ops policy")} (${esc(c.licensedBy.docId)}), accepted ${at(c.licensedBy.acceptedAt)}</p>` : `<p class="none">No signed Ops policy is recorded before it landed.</p>`}
<h3>The landing</h3>
<table><tbody>
<tr><th>Landing</th><td>${esc(c.landing.id)} · branch ${esc(c.landing.branch)} · session ${esc(c.landing.sessionId ?? "—")}</td></tr>
<tr><th>Head asked</th><td>${short(c.landing.headSha)} at ${at(c.landing.askedAt)}</td></tr>
<tr><th>Landed</th><td>${short(c.landing.landedSha)} at ${at(c.landing.landedAt)}</td></tr>
</tbody></table>
${c.checks.length ? `<table><thead><tr><th>Check</th><th>Commit</th><th>Outcome</th><th>Started</th><th>Ended</th></tr></thead><tbody>${c.checks.map((k) => `<tr><td>${esc(k.name)}</td><td>${short(k.sha)}${k.setAside ? " · attempt set aside" : ""}</td><td>${esc(k.state)}</td><td>${at(k.startedAt)}</td><td>${at(k.endedAt)}</td></tr>`).join("")}</tbody></table>` : `<p class="none">It ran no checks.</p>`}
<h3>Its Verify</h3>
${c.verify.rounds.length ? c.verify.rounds.map((v) => round(v, c.verify.passed)).join("") : `<p class="none">No Verify round read this branch${c.verify.passed ? "" : ", and its landing went through no Verify gate"}.</p>`}
<h3>Deliveries that carried it</h3>
${c.deliveries.length ? c.deliveries.map(delivery).join("") : `<p class="none">Not delivered yet.</p>`}
</section>`;
}

/** The page up to its first change: what the record covers, and the policies accepted by the month's end. */
export function changeRecordHtmlHead(r: RecordReading["head"], changes: number, delivered: number, unread: string[]): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${esc(CHANGE_RECORD_CSP)}">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(`Record of changes · ${r.product.name} · ${r.month}`)}</title>
<style>${STYLE}</style></head><body>
<h1>Record of changes: ${esc(r.product.name)}, ${esc(r.month)}</h1>
<p class="meta">Every change landed or delivered from ${at(r.since)} to ${at(r.until)}. Taken ${at(r.takenAt)} by ${esc(r.takenBy.name)}, as ${esc(r.takenBy.as)} (${esc(r.takenBy.source)}). ${esc(r.format)}; the same record is exported as JSON.</p>
<p>${count(changes, "change")}, ${esc(delivered)} carried by a delivery so far.</p>
${unread.length ? `<p>What couldn't be read:</p><ul>${unread.map((u) => `<li>${esc(u)}</li>`).join("")}</ul>` : ""}
<h2>Policies accepted up to the month's end</h2>
${decisions(r.acceptances)}
`;
}

export const CHANGE_RECORD_HTML_TAIL = "\n</body></html>\n";

/** The record as a page: escaped throughout, with a policy that lets nothing in it run. */
export function changeRecordHtml(r: ChangeRecord): string {
  const delivered = r.changes.filter((c) => c.deliveries.length > 0).length;
  return changeRecordHtmlHead(r, r.changes.length, delivered, r.unread) + r.changes.map(changeHtml).join("\n") + CHANGE_RECORD_HTML_TAIL;
}
