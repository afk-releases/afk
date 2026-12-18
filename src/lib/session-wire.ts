import { createProductMcpServer } from "./harness-mcp";
import { clientDocsTools } from "./tools/surfaces";
import { wikiTools } from "./tools/wiki";
import { answerStale } from "./tools/delivery-lead";
import { peerTools } from "./tools/peers";
import { conversationTools, filingTools, tidyingTools } from "./tools/conversations";
import { wireSessionFactories } from "./session-factories";
// What needs no tool (AFK-11079): the inbox's and the roles' factories, a
// pod's hello and silence, a client's move, a cell's reports and the session
// manager, wired as it loads.
import "./session-core-wire";

/**
 * Wires what the session code calls above it (AFK-5214): the harness and
 * docs servers a spawn makes, a filer's answer to the Delivery lead, and a
 * Kiro session's peer tools. Each reaches the session manager at load, so
 * `session-factories.ts`, below it, declares them, and this module, above
 * them all, sets them. Loading it wires them, and loads
 * `session-core-wire.ts`, which wires the rest (AFK-5217, AFK-5226), so
 * `instrumentation.ts` loads it before any session starts.
 */
wireSessionFactories({ productMcpServer: createProductMcpServer, clientDocsTools, wikiTools, answerStale, peerTools, conversationTools, tidyingTools, filingTools });
