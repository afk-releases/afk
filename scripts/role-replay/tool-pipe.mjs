// afk-tool's calls over one long-lived process: one JSON line in, {tool, args}; one JSON line out, {code, text}.
// lib.py keeps one of these open, so a harvest of hundreds of reads pays node's start and the tool listing once.
// It runs afk-tool's own main for each call, so each call goes to the runner as afk-tool's does.
import { createInterface } from "node:readline";
const { main } = await import(process.env.RR_AFK_TOOL_MJS ?? "/opt/afk/app/runner/afk-tool.mjs");
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const { tool, args } = JSON.parse(line);
  let text = "";
  let code;
  try {
    code = await main([tool], { stdin: async () => JSON.stringify(args), out: (s) => { text += s; } });
  } catch (e) {
    code = 2;
    text = e instanceof Error ? e.message : String(e);
  }
  process.stdout.write(JSON.stringify({ code, text }) + "\n");
}
