// A role's briefing, rendered by afk's own builders over a context read from the store:
//   render.mts spec.json > briefing.txt
// spec: { role, ref, served: string[], context, whosWho?, peerPrefix?, roleDocs?: { [title]: id }, line?: { from, to } }
// The role's reference is named as roleReference names it: ROLE_REFERENCE_TITLES's title, with its id among roleDocs.
// `line` swaps one exact sentence of the briefing (an arm that changes words); it must occur exactly once.
import { readFileSync } from "node:fs";
import { join } from "node:path";
const A = join(process.env.RR_AFK ?? join(import.meta.dirname, "..", ".."), "src/lib");
const { productPreamble, rolePreamble, OPS_SOURCING_CLAUSE, OPS_POLICY_PEOPLE_RULE } = await import(join(A, "preambles.ts"));
const { ROLE_COPY } = await import(join(A, "role-copy.ts"));
const { SUBJECT_ASKER_JOBS } = await import(join(A, "domain/jobs.ts"));
const { ROLE_REFERENCE_TITLES } = await import(join(A, "domain/sessions.ts"));
const s = JSON.parse(readFileSync(process.argv[2], "utf8"));
const refTitle: string | undefined = (ROLE_REFERENCE_TITLES as never)[s.role];
const whosWho = s.whosWho ?? { scope: "the product", people: [], here: [], owner: null };
const base = productPreamble({
  workspaceReady: true, workspacePath: "/afk-disk/workspace", peerPrefix: s.peerPrefix ?? "afk/", builds: false,
  commitsSinceArchPass: 0, everHadArchPass: true, archPassScheduled: true, opsManager: true,
  landing: { lander: true, byHand: false }, whosWho, inCell: true, setup: null, context: s.context,
} as never);
let out: string = rolePreamble({
  basePreamble: base, role: (ROLE_COPY as never)[s.role], served: new Set(s.served),
  self: { ref: s.ref, sessionName: `${s.peerPrefix ?? "afk/"}role/${s.ref}` },
  extra: s.role === "ops_manager" ? `${OPS_SOURCING_CLAUSE} ${OPS_POLICY_PEOPLE_RULE}` : undefined,
  namesSubjects: (SUBJECT_ASKER_JOBS as string[]).includes(s.role),
  reference: refTitle ? { title: refTitle, id: s.roleDocs?.[refTitle] ?? null } : undefined,
} as never);
if (s.line) {
  if (out.split(s.line.from).length !== 2) throw new Error("the sentence an arm swaps is not in the briefing exactly once");
  out = out.replace(s.line.from, s.line.to);
}
process.stdout.write(out);
