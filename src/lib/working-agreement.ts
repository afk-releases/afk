import { parse as parseYaml, YAMLParseError } from "yaml";

/**
 * The Working agreement (AFK-2654, U7 of AFK-2418's plan): the ops manager's
 * signed document on an unmanaged product, in place of the Ops policy. It
 * licenses everything afk does in the team's own tools, and says how afk
 * treats the team.
 *
 * Its body holds only the terms and the prose sections. The terms are one
 * ```working-agreement block, which code enforces: parsed and checked here,
 * when the document is written, against the block's schema and the
 * product's connections. The prose sections are what a judge reads each
 * filing against (AFK-2655), so each has a fixed heading a refusal can name.
 * Acceptance is shown from `accepted_at` and the amendment record, and
 * connection events from the connections, never written into the body.
 *
 * Pure: the connections a check reads are handed in (`AgreementPlaces`), so
 * a store transaction can check a body without awaiting anything.
 */

export const WORKING_AGREEMENT_FENCE = "working-agreement";

/** The heading the block sits under. */
export const TERMS_HEADING = "Terms";

/**
 * The prose sections, by their fixed headings, in the order the template
 * writes them. The first introduces the team; the four after it are what
 * the judge reads every filing against, and each must be there.
 */
export const INTRO_SECTION = "Who they are and how they work";
export const AGREEMENT_SECTIONS = ["What is worth filing", "What not to file", "How they like issues written", "What they have asked of afk"] as const;

export type AgreementSection = (typeof AGREEMENT_SECTIONS)[number];

/** The roles the agreement names. The ops manager holds the agreement, so it is never one of them. */
export const AGREEMENT_ROLES = ["architect", "security_lead", "tech_lead"] as const;

export type AgreementRole = (typeof AGREEMENT_ROLES)[number];

/**
 * The roles whose switch the agreement drives (AFK-2418's answer, 9 Nov
 * 2026): the Security lead is on from birth on every product (AFK-2864),
 * so its entry only licenses its findings to file upstream.
 */
export const SWITCHED_ROLES: readonly AgreementRole[] = ["architect", "tech_lead"];

/** The terms, every field filled: what the block says, or its default. */
export interface AgreementTerms {
  tracker: {
    /** The issue type afk files as, or null for the tracker's own default. */
    issueType: string | null;
    /** The tracker's fields afk fills on every issue, by field. */
    required: Record<string, string[]>;
    labels: string[];
    /** The tracker's confidential route as the block names it, or null for none: a security finding then goes to the work's owner. */
    confidential: string | null;
  };
  /** The parent page afk writes only its own pages under, or null for no wiki writes. */
  wiki: { parent: string } | null;
  roles: Record<AgreementRole, boolean>;
  /** Only off until a team asks for pull requests (Decided 5). */
  pullRequests: false;
  volume: { openAtOnce: number; newPerWeek: number; digest: "off" | "weekly" };
  followUp: { nudgeAfterDays: number; then: "owner" };
  stop: { label: string };
}

/** What a block missing a field takes (the template's *Notes*). */
export const AGREEMENT_DEFAULTS: AgreementTerms = {
  tracker: { issueType: null, required: {}, labels: [], confidential: null },
  wiki: null,
  roles: { architect: false, security_lead: false, tech_lead: false },
  pullRequests: false,
  volume: { openAtOnce: 5, newPerWeek: 3, digest: "off" },
  followUp: { nudgeAfterDays: 14, then: "owner" },
  stop: { label: "afk-pause" },
};

/**
 * Where afk can reach on the product, as its connections say, which the
 * block is checked against: the tracker and whether its tool offers a
 * confidential route, the wiki, and the code host.
 */
export interface AgreementPlaces {
  code: { tool: string; place: string } | null;
  tracker: { tool: string; place: string; confidential: string | null } | null;
  wiki: { tool: string; place: string } | null;
}

export const NO_PLACES: AgreementPlaces = { code: null, tracker: null, wiki: null };

/** The block's text, or null where the body has none. */
export function agreementBlock(content: string): string | null {
  const m = new RegExp("^```" + WORKING_AGREEMENT_FENCE + "[^\\n]*\\n([\\s\\S]*?)^```", "m").exec(content);
  return m ? m[1] : null;
}

type Raw = Record<string, unknown>;

const isMap = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);

/** Reads one map's fields, refusing a field it doesn't know. */
function fields(at: string, v: unknown, known: readonly string[], errors: string[]): Raw {
  if (v === undefined || v === null) return {};
  if (!isMap(v)) {
    errors.push(`${at} is a list of fields, one per line`);
    return {};
  }
  for (const k of Object.keys(v)) if (!known.includes(k)) errors.push(`${at ? `${at}.` : ""}${k} is not a field the agreement knows (it knows ${known.join(", ")})`);
  return v;
}

function text(at: string, v: unknown, errors: string[]): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v === "string" || typeof v === "number") return String(v).trim() || null;
  errors.push(`${at} is one value`);
  return null;
}

function list(at: string, v: unknown, errors: string[]): string[] {
  if (v === undefined || v === null) return [];
  const items = Array.isArray(v) ? v : [v];
  if (!items.every((x) => typeof x === "string" || typeof x === "number")) {
    errors.push(`${at} is a list of values`);
    return [];
  }
  return items.map((x) => String(x).trim()).filter(Boolean);
}

function whole(at: string, v: unknown, fallback: number, errors: string[]): number {
  if (v === undefined || v === null) return fallback;
  if (typeof v === "number" && Number.isInteger(v) && v > 0) return v;
  errors.push(`${at} is a whole number above 0`);
  return fallback;
}

/** on/off as YAML reads them: `on` and `off` are strings to YAML 1.2, true and false to some writers. */
function onOff(at: string, v: unknown, errors: string[]): boolean | null {
  if (v === undefined || v === null) return null;
  if (v === true || v === "on") return true;
  if (v === false || v === "off") return false;
  errors.push(`${at} is on or off`);
  return null;
}

export type ParsedAgreement = { terms: AgreementTerms; errors: string[] };

/**
 * The block's terms, each missing field at its default, with every reason
 * the block can't stand: a field the agreement doesn't know, a value of the
 * wrong shape, and `pull_requests` set to anything but off. Null where the
 * body has no block at all.
 */
export function parseAgreement(content: string): ParsedAgreement | null {
  const block = agreementBlock(content);
  if (block === null) return null;
  const errors: string[] = [];
  let doc: unknown;
  try {
    doc = parseYaml(block) ?? {};
  } catch (e) {
    const why = e instanceof YAMLParseError ? e.message.split("\n")[0] : String(e);
    return { terms: AGREEMENT_DEFAULTS, errors: [`the terms don't read as YAML: ${why}`] };
  }
  const top = fields("", doc, ["tracker", "wiki", "roles", "pull_requests", "volume", "follow_up", "stop"], errors);
  const d = AGREEMENT_DEFAULTS;

  const tr = fields("tracker", top.tracker, ["issue_type", "required", "labels", "confidential"], errors);
  const required: Record<string, string[]> = {};
  if (tr.required !== undefined && tr.required !== null) {
    if (!isMap(tr.required)) errors.push("tracker.required is a list of fields, each with its values");
    else for (const [k, v] of Object.entries(tr.required)) required[k] = list(`tracker.required.${k}`, v, errors);
  }
  const confidential = text("tracker.confidential", tr.confidential, errors);

  const wk = top.wiki === undefined || top.wiki === null ? null : fields("wiki", top.wiki, ["parent"], errors);
  const parent = wk ? text("wiki.parent", wk.parent, errors) : null;
  if (wk && !parent) errors.push("wiki.parent names the page afk writes its own pages under; leave wiki out for no wiki writes");

  const rl = fields("roles", top.roles, AGREEMENT_ROLES, errors);
  const roles = { ...d.roles };
  for (const r of AGREEMENT_ROLES) roles[r] = onOff(`roles.${r}`, rl[r], errors) ?? d.roles[r];

  if (top.pull_requests !== undefined && top.pull_requests !== null && top.pull_requests !== "off" && top.pull_requests !== false) {
    errors.push("pull_requests takes only off: afk opens no pull requests until a team asks for them");
  }

  const vol = fields("volume", top.volume, ["open_at_once", "new_per_week", "digest"], errors);
  const digest = vol.digest === undefined || vol.digest === null || vol.digest === "off" || vol.digest === false ? "off" : vol.digest === "weekly" ? "weekly" : null;
  if (digest === null) errors.push("volume.digest is off or weekly");

  const fu = fields("follow_up", top.follow_up, ["nudge_after_days", "then"], errors);
  if (fu.then !== undefined && fu.then !== null && fu.then !== "owner") errors.push("follow_up.then takes only owner: after its one comment, afk tells the work's owner and says nothing more");

  const st = fields("stop", top.stop, ["label"], errors);

  return {
    terms: {
      tracker: {
        issueType: text("tracker.issue_type", tr.issue_type, errors),
        required,
        labels: list("tracker.labels", tr.labels, errors),
        confidential: confidential && confidential.toLowerCase() !== "none" ? confidential : null,
      },
      wiki: parent ? { parent } : null,
      roles,
      pullRequests: false,
      volume: {
        openAtOnce: whole("volume.open_at_once", vol.open_at_once, d.volume.openAtOnce, errors),
        newPerWeek: whole("volume.new_per_week", vol.new_per_week, d.volume.newPerWeek, errors),
        digest: digest ?? "off",
      },
      followUp: { nudgeAfterDays: whole("follow_up.nudge_after_days", fu.nudge_after_days, d.followUp.nudgeAfterDays, errors), then: "owner" },
      stop: { label: text("stop.label", st.label, errors) ?? d.stop.label },
    },
    errors,
  };
}

/** The body's `##` sections, by heading, in order, each with what sits under it. */
export function agreementSections(content: string): { heading: string; body: string }[] {
  const out: { heading: string; body: string }[] = [];
  let at: { heading: string; lines: string[] } | null = null;
  let fenced = false;
  for (const line of content.split("\n")) {
    if (/^```/.test(line)) fenced = !fenced;
    const h = !fenced && /^##\s+(.+?)\s*#*\s*$/.exec(line);
    if (h && !line.startsWith("###")) {
      if (at) out.push({ heading: at.heading, body: at.lines.join("\n").trim() });
      at = { heading: h[1], lines: [] };
    } else if (at) at.lines.push(line);
  }
  if (at) out.push({ heading: at.heading, body: at.lines.join("\n").trim() });
  return out;
}

/**
 * Why a body can't stand as this product's Working agreement, or null: its
 * block (unknown fields, wrong shapes, pull requests on), the block against
 * the connections (a wiki entry with no wiki connection, a confidential
 * route the tracker doesn't offer), and the body's shape (the terms and the
 * sections, and nothing else).
 */
export function agreementRefusal(content: string, places: AgreementPlaces): string | null {
  const parsed = parseAgreement(content);
  const errors: string[] = [];
  if (!parsed) errors.push(`it has no \`\`\`${WORKING_AGREEMENT_FENCE} block of terms under ## ${TERMS_HEADING}`);
  else {
    errors.push(...parsed.errors);
    const t = parsed.terms;
    if (t.wiki && !places.wiki) errors.push("wiki names a parent page, but this product has no wiki connection: connect its wiki first, or leave wiki out");
    if (t.tracker.confidential) {
      if (!places.tracker) errors.push("tracker.confidential names a confidential route, but this product has no tracker connection");
      else if (!places.tracker.confidential) errors.push(`tracker.confidential names a confidential route, but ${places.tracker.tool} offers none: write none, and security findings go to the work's owner instead`);
    }
  }
  const allowed = new Set<string>([TERMS_HEADING, INTRO_SECTION, ...AGREEMENT_SECTIONS]);
  const sections = agreementSections(content);
  const headings = sections.map((s) => s.heading);
  for (const h of headings) {
    if (!allowed.has(h)) errors.push(`"## ${h}" is not one of its sections: the body holds only ## ${TERMS_HEADING}, ## ${INTRO_SECTION} and ${AGREEMENT_SECTIONS.map((s) => `## ${s}`).join(", ")}`);
  }
  for (const h of [TERMS_HEADING, ...AGREEMENT_SECTIONS]) if (!headings.includes(h)) errors.push(`it has no ## ${h} section`);
  for (const h of new Set(headings)) if (headings.filter((x) => x === h).length > 1) errors.push(`it has ## ${h} more than once`);
  if (errors.length === 0) return null;
  return `The Working agreement can't be written as it stands: ${errors.join("; ")}. Nothing was written.`;
}

/**
 * Whether an agreement is in force: accepted, and not paused by the team.
 * Until it is, afk writes nothing in the team's tools, and the filing gate
 * (AFK-2655) refuses saying which.
 */
export function agreementInForce(agreement: { acceptedAt: string | null } | null, paused: boolean): { inForce: true } | { inForce: false; why: "none" | "not_accepted" | "paused" } {
  if (!agreement) return { inForce: false, why: "none" };
  if (!agreement.acceptedAt) return { inForce: false, why: "not_accepted" };
  if (paused) return { inForce: false, why: "paused" };
  return { inForce: true };
}

const ROLE_WORD: Record<AgreementRole, string> = { architect: "architect", security_lead: "Security lead", tech_lead: "Tech lead" };

const and = (xs: string[]) => (xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

const TOOL_NAME: Record<string, string> = { github: "GitHub", "github-issues": "GitHub Issues", jira: "Jira", confluence: "Confluence" };
const toolName = (tool: string) => TOOL_NAME[tool] ?? tool;

/** A place as a row says it: Jira's site dropped, so `harbour-foods.atlassian.net/PAY` reads PAY. */
function shortPlace(place: string): string {
  const slash = place.indexOf("/");
  return /\.atlassian\.net$/i.test(place.slice(0, slash)) ? place.slice(slash + 1) : place;
}

/** One term in words, as the card draws it (board 2): what it is, and what it says. */
export interface TermRow {
  label: string;
  words: string;
}

/**
 * The terms in words, one row per field (board 2 of AFK-2418's design),
 * with the code host it reads and what every issue says beside them. Read
 * against the connections, so a row says where in words.
 */
export function termsInWords(t: AgreementTerms, places: AgreementPlaces, productName: string): TermRow[] {
  const rows: TermRow[] = [];
  if (places.code) rows.push({ label: "Reads", words: `${toolName(places.code.tool)} ${places.code.place}, as connected` });
  const tr = t.tracker;
  const where = places.tracker ? `${toolName(places.tracker.tool)} ${shortPlace(places.tracker.place)}` : "the team's tracker, once it is connected";
  const required = Object.entries(tr.required).map(([k, v]) => `${k} ${v.join(", ")}`);
  const filesIn = [`${where}${tr.issueType ? `, as a ${tr.issueType}` : ""}`, ...(required.length ? [`with ${and(required)}`] : []), ...(tr.labels.length ? [`labelled ${tr.labels.join(", ")}`] : [])];
  rows.push({ label: "Files in", words: filesIn.join(", ") });
  rows.push({ label: "Security findings", words: tr.confidential ? `${tr.confidential}, so only those it names see them` : "Not filed: each goes to the owner of the work instead" });
  rows.push({
    label: "Writes pages in",
    words: t.wiki
      ? `${places.wiki ? `${toolName(places.wiki.tool)} ${shortPlace(places.wiki.place)}` : "the team's wiki"}, under ${t.wiki.parent}, and only pages afk made`
      : "Nowhere: afk writes no wiki pages",
  });
  const on = AGREEMENT_ROLES.filter((r) => t.roles[r]).map((r) => ROLE_WORD[r]);
  const off = AGREEMENT_ROLES.filter((r) => !t.roles[r]).map((r) => ROLE_WORD[r]);
  rows.push({ label: "Roles", words: [on.length ? `${and(on)} on.` : "", off.length ? `${and(off)} off.` : ""].filter(Boolean).join(" ") });
  rows.push({ label: "Pull requests", words: "Off. A change afk proposes is attached to its issue." });
  rows.push({
    label: "How much",
    words: t.volume.digest === "weekly"
      ? "One issue a week, gathering what afk would have filed"
      : `At most ${t.volume.openAtOnce} open at once, and ${t.volume.newPerWeek} new a week`,
  });
  rows.push({ label: "Each issue says", words: `That an agent filed it, and which work outside ${productName} needs it` });
  rows.push({ label: "Following up", words: `One comment after ${t.followUp.nudgeAfterDays} days without a reply. After that, the owner of the work is told.` });
  rows.push({ label: "To pause afk", words: `The team adds the label ${t.stop.label} to any afk issue` });
  // Each row reads as a sentence, whatever word the block or a role starts it with.
  return rows.map((r) => ({ ...r, words: r.words.charAt(0).toUpperCase() + r.words.slice(1) }));
}

/**
 * The exact edit that sets one role on or off in a body's block (AFK-2654):
 * the role's line where the block has one, else a line added under
 * `roles:`, else a `roles:` map added at the block's end. Null where the
 * body has no block, or the role already reads so.
 */
export function roleEdit(content: string, role: AgreementRole, on: boolean): { oldString: string; newString: string } | null {
  const block = agreementBlock(content);
  const parsed = parseAgreement(content);
  if (block === null || !parsed || parsed.terms.roles[role] === on) return null;
  const word = on ? "on" : "off";
  const lines = block.split("\n");
  const rolesAt = lines.findIndex((l) => /^roles\s*:\s*(#.*)?$/.test(l));
  if (rolesAt >= 0) {
    let i = rolesAt + 1;
    for (; i < lines.length && /^\s+\S/.test(lines[i]); i++) {
      const m = new RegExp(`^(\\s+)${role}\\s*:\\s*([^#\\s]*)(\\s*#.*)?$`).exec(lines[i]);
      if (m) return { oldString: `${lines[rolesAt]}\n${lines.slice(rolesAt + 1, i + 1).join("\n")}`, newString: `${lines[rolesAt]}\n${[...lines.slice(rolesAt + 1, i), `${m[1]}${role}: ${word}${m[3] ?? ""}`].join("\n")}` };
    }
    const indent = /^(\s+)/.exec(lines[rolesAt + 1] ?? "")?.[1] ?? "  ";
    return { oldString: lines[rolesAt], newString: `${lines[rolesAt]}\n${indent}${role}: ${word}` };
  }
  const fence = "```" + WORKING_AGREEMENT_FENCE;
  const start = content.indexOf(fence);
  const closeAt = content.indexOf("\n```", start + fence.length);
  const tail = content.slice(start, closeAt);
  return { oldString: tail, newString: `${tail}${tail.endsWith("\n") ? "" : "\n"}roles:\n  ${role}: ${word}` };
}
