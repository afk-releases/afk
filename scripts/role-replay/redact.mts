// Re-runs afk's redactJsonl, pattern rules only, over each file in place: redact.mts FILE...
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const R = process.env.RR_AFK ?? join(import.meta.dirname, "..", "..");
const { makeRules, redactJsonl } = await import(join(R, "src/lib/redaction.ts"));
let n = 0;
for (const f of process.argv.slice(2)) {
  const r = redactJsonl(readFileSync(f, "utf8"), makeRules([]));
  writeFileSync(f, r.text, { mode: 0o600 });
  n += r.count;
}
console.log(JSON.stringify({ files: process.argv.length - 2, redacted: n }));
