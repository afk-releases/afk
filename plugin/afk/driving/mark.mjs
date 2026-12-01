// mark.mjs <dir> <step> — mark a journey step as it begins, for a step
// driven outside the browser (a till script over Bash): appends the step and
// Date.now() to the recording directory page.afk.begin() made, where
// page.afk.stop() reads it back with the browser's own marks (rec.cjs).
// Run it immediately before the step's script: `node mark.mjs <dir> 2 && node step2.mjs`.
import fs from "node:fs";
import path from "node:path";

const [dir, step] = process.argv.slice(2);
const n = Number(step);
if (!dir || !Number.isInteger(n) || n < 1 || !fs.existsSync(dir)) {
  console.error("usage: mark.mjs <recording dir> <step from 1>");
  process.exit(1);
}
const at = Date.now();
fs.appendFileSync(path.join(dir, "marks.jsonl"), JSON.stringify({ step: n, at }) + "\n");
console.log(`step ${n} marked at ${at}`);
