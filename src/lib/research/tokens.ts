/**
 * Which research pods this hub knows (AFK-1007): each pod's token hash and
 * its parent session, for the sign-in gate and the cell check, which must
 * not load the cells' whole module graph. `cells/research.ts` writes it as
 * pods start and end.
 */

const g = globalThis as unknown as { __afkResearchTokens?: { byHash: Map<string, string>; parentOf: Map<string, string> } };
const known = (g.__afkResearchTokens ??= { byHash: new Map(), parentOf: new Map() });

/** A pod is live: its token reaches its own routes, from its parent's cell. */
export function noteResearchPod(id: string, tokenHash: string, parentId: string): void {
  known.byHash.set(tokenHash, id);
  known.parentOf.set(id, parentId);
}

/** A pod is over: its token reaches nothing. */
export function forgetResearchPod(id: string): void {
  for (const [hash, pod] of known.byHash) if (pod === id) known.byHash.delete(hash);
  known.parentOf.delete(id);
}

/** The research pod whose token hashes to this, while it lives: the sign-in gate's lookup. */
export function researchWithToken(tokenHash: string): string | null {
  return known.byHash.get(tokenHash) ?? null;
}

/** A live research pod's parent session, or null. */
export function researchParent(id: string): string | null {
  return known.parentOf.get(id) ?? null;
}

/** For tests. */
export function forgetResearchTokens(): void {
  known.byHash.clear();
  known.parentOf.clear();
}
