import { readFileSync } from "node:fs";
import path from "node:path";

export const dynamic = "force-dynamic";

/**
 * The Mac service's helper for a session's scripts (AFK-695): install a
 * build on a lease, fetch a job's files. Served by the running afk, so it
 * always matches the routes it calls and no product keeps a copy.
 */
export async function GET() {
  const source = readFileSync(path.join(/*turbopackIgnore: true*/ process.cwd(), "mac-agent", "mac.mjs"), "utf8");
  return new Response(source, { headers: { "content-type": "text/javascript; charset=utf-8" } });
}
