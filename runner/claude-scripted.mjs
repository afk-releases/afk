/**
 * afk's scripted CLI (AFK-1369, `scripted-cli.mts`), as the Agent SDK starts
 * a CLI: a `.mjs` it runs with node. A pod starts it through the runner
 * image's `bin/claude-scripted`, with the image's own node.
 */
import { main } from "./scripted-cli.mts";

await main();
