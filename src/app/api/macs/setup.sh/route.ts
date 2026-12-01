import { readFileSync } from "node:fs";
import path from "node:path";

export const dynamic = "force-dynamic";

/**
 * The Mac setup script (AFK-647), served so *Add a Mac…*'s one command works
 * on a Mac with no afk checkout: `curl -fsSL <afk>/api/macs/setup.sh | bash
 * -s -- --join <afk> <code>` (AFK-646).
 */
export async function GET() {
  const script = readFileSync(path.join(/*turbopackIgnore: true*/ process.cwd(), "scripts", "setup-mac.sh"), "utf8");
  return new Response(script, { headers: { "content-type": "text/x-shellscript; charset=utf-8" } });
}
