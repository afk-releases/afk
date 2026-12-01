/**
 * The scopes afk's Vercel integration asks for, as Vercel's Integrations
 * Console names them, each at a level Vercel offers (AFK-6996). The
 * callback reads the team (`GET /v2/teams/:id`, Team) and its projects
 * (Projects); a delivery deploys (Deployments) and lists a project's
 * variables (Project Environment Variables, which Vercel offers at
 * Read/Write only).
 */
export const VERCEL_SCOPES = ["Deployments: Read/Write", "Projects: Read/Write", "Project Environment Variables: Read/Write", "Team: Read"] as const;

/** Whether a set of scopes, as the card names them, lets a call needing `scope` at `level` through: Read/Write covers Read. */
export function vercelGrants(scopes: readonly string[], scope: string, level: "Read" | "Read/Write"): boolean {
  return scopes.some((s) => {
    const [name, has] = s.split(": ");
    return name === scope && (has === "Read/Write" || has === level);
  });
}
