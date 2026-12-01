// A wake afk kept only as an event, re-worded with afk's own templates: wake.mts spec.json > wake.txt
// spec: { kind: "peer", to, from, text } | { kind: "questions", todo: { ref, title }, questions, role }
//     | { kind: "asked", ref, who, questions, role }
import { readFileSync } from "node:fs";
import { join } from "node:path";
const A = join(process.env.RR_AFK ?? join(import.meta.dirname, "..", ".."), "src/lib");
const { peerRoleMessage } = await import(join(A, "wakes.ts"));
const { roleRoutedQuestionsMessage, askedRoleMessage } = await import(join(A, "preambles.ts"));
const { ROLE_COPY } = await import(join(A, "role-copy.ts"));
const s = JSON.parse(readFileSync(process.argv[2], "utf8"));
const role = s.role ? (ROLE_COPY as unknown as Record<string, { self: string }>)[s.role].self : undefined;
const out = s.kind === "peer"
  ? peerRoleMessage(s.to, s.from, s.text)
  : s.kind === "asked"
    ? askedRoleMessage({ ref: s.ref, who: s.who, questions: s.questions, role, ops: s.role === "ops_manager" } as never)
    : roleRoutedQuestionsMessage({ todo: s.todo, questions: s.questions, role, ops: s.role === "ops_manager" } as never);
process.stdout.write(String(out));
