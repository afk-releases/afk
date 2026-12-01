/**
 * afk's scripted ACP agent (AFK-6741, `scripted-acp.mts`), as a Kiro
 * session's runner starts kiro-cli: a `.mjs` it runs with node. A pod starts
 * it through the runner image's `bin/kiro-scripted`, with the image's own
 * node, where Kiro is the stand-in.
 */
import { main } from "./scripted-acp.mts";

await main();
