/**
 * The stdio proxy a Kiro session's Playwright MCP server runs behind
 * (AFK-6743, `src/lib/playwright-inline.ts`): a `.mjs` the runner names as
 * the server's command, run with the image's node, the server's own command
 * and arguments after it.
 */
import { main } from "../src/lib/playwright-inline.ts";

main();
