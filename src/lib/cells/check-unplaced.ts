/**
 * How a check's error opens where its pod passed its deadline and no node
 * took it, as the cell's agent writes it (`checkPastDeadline` in
 * `cell-agent/agent.mts`), which `cell-agent/checks-pool.test.ts` pins to
 * the agent's own answer (AFK-12806).
 */
export const NO_NODE_TOOK = "no node took the check's pod";

/** Whether a check pod's answer says no node took it before its deadline (AFK-12806). */
export const unplacedOf = (answer: { error: string | null }) => answer.error?.startsWith(NO_NODE_TOOK) === true;
