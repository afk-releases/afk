import { writeFileSync } from "node:fs";
import path from "node:path";

/** The image a stand-in screenshot carries: a PNG's signature, base64. */
export const STAND_IN_PNG = Buffer.from("89504e470d0a1a0a", "hex").toString("base64");

/**
 * A stand-in Playwright MCP server (AFK-10252), written into `dir`: a node
 * script answering over stdio as @playwright/mcp does, its three browser
 * tools listed, each call answered with what reached it (the tool, its
 * arguments, how many handshakes it has had, its pid, cwd and `FAKE_SEEN`),
 * a screenshot with an image. Before each answer it says a notification and
 * a request of its own under the same id, which a client must not take for
 * the answer. `FAKE_MODE=die` ends it at start after a line on stderr, and
 * `mute` leaves `initialize` unanswered; the tool `browser_hang` is never
 * answered and `browser_exit` ends it. Returns the script's path.
 */
export function standInBrowser(dir: string): string {
  const file = path.join(dir, "stand-in-playwright-mcp.mjs");
  writeFileSync(
    file,
    `import { createInterface } from "node:readline";
const mode = process.env.FAKE_MODE ?? "";
if (mode === "die") { process.stderr.write("chromium: no such file\\n"); process.exit(3); }
const say = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
let inits = 0;
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  if (m.method === "initialize") {
    inits++;
    if (mode === "mute") return;
    return say({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "Playwright", version: "0.0.83" } } });
  }
  if (m.method === "tools/list") return say({ jsonrpc: "2.0", id: m.id, result: { tools: ["browser_navigate", "browser_snapshot", "browser_take_screenshot"].map((name) => ({ name, description: name + ".", inputSchema: { type: "object" } })) } });
  if (m.method === "tools/call") {
    const { name, arguments: args } = m.params;
    if (name === "browser_hang") return;
    if (name === "browser_exit") process.exit(1);
    // Server-side traffic the host must not take for an answer: a notification, and a request of the server's own under the same id.
    say({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "working" } });
    say({ jsonrpc: "2.0", id: m.id, method: "roots/list" });
    const content = name === "browser_take_screenshot"
      ? [{ type: "text", text: "Took the viewport screenshot" }, { type: "image", data: "${STAND_IN_PNG}", mimeType: "image/png" }]
      : [{ type: "text", text: JSON.stringify({ name, args, inits, pid: process.pid, cwd: process.cwd(), env: process.env.FAKE_SEEN ?? null }) }];
    return say({ jsonrpc: "2.0", id: m.id, result: { content } });
  }
  say({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "no such method" } });
});
`,
  );
  return file;
}
