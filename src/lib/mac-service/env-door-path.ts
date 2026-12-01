/**
 * Where a cell's agent dials a Do's environment's machines door back to, on
 * the hub's side port (AFK-1683, `env-agent.ts`): under its own agent routes,
 * which a cell's token alone reaches. Apart, so the side port reads it
 * without loading the Mac service.
 */
export const ENV_DOOR_PATH = "/api/cells/agent/env-door";
