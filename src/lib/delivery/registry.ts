import { onHub } from "../hub";

/**
 * Images by digest between registries (AFK-636): what a delivery copies from
 * afk's Zot into a target's own registry. The copy is one unit with its
 * inputs and a result, never woven through an adapter, because once afk's
 * hub and a client's cell are apart (AFK-805) it runs as a job in the cell
 * that holds the client's Zot (AFK-811).
 *
 * Only a hub copies or reads one, in the cell that serves the client
 * (AFK-2282): the cell reads the registry's sign-in, a delivery credential,
 * under the client's own delivery identity.
 */

export interface CopyImage {
  /** `host/repository@sha256:…`, on afk's Zot. */
  source: string;
  /** `host/repository`, in the target's registry. */
  target: string;
  /** Tags the copy carries there: the version, and the target's own moving tag. */
  tags: string[];
  /** The target registry's sign-in, as a reference; null for afk's own Zot. */
  credential: string | null;
  /**
   * The client whose artefact this is. On a hub its artefacts live only in
   * the Zot of the cell that serves it, so the copy runs there (AFK-811).
   */
  clientId?: string;
}

export interface CopiedImage {
  digest: string;
  output: string;
}

/**
 * The digest a tag names in a registry now, or null where it names nothing.
 * On a hub, read in the cell that serves the client (AFK-1195), as the copy
 * runs there: the hub holds no delivery secret and reaches no target registry.
 */
export async function digestOf(ref: string, credential: string | null, clientId?: string): Promise<string | null> {
  if (!onHub()) throw new Error(`only a hub reads ${ref}, in the cell of the client it belongs to: this server reads no registry (AFK-2282)`);
  if (!clientId) throw new Error(`a hub reads ${ref} only in the cell of the client it belongs to, and none was named`);
  const { digestInCell } = await import("../cells/coordinator");
  return digestInCell({ clientId, ref, credential });
}

/** Copy one image by digest, with its tags. The digest is the source's, unchanged: a copy never rebuilds. */
export async function copyImage(input: CopyImage): Promise<CopiedImage> {
  if (!onHub()) throw new Error(`only a hub copies ${input.source}, in the cell of the client it belongs to: this server copies no image (AFK-2282)`);
  return copyInItsCell(input);
}

/**
 * On a hub, the copy runs as a Job in the cell that serves the client
 * (AFK-811): the hub can't reach into a cell's Zot. The cell reads the
 * target's sign-in under the client's own delivery identity, and answers
 * with the digest the target now holds.
 */
async function copyInItsCell(input: CopyImage): Promise<CopiedImage> {
  if (!input.clientId) throw new Error(`a hub copies ${input.source} only in the cell of the client it belongs to, and none was named`);
  const digest = input.source.split("@")[1];
  if (!digest?.startsWith("sha256:")) throw new Error(`${input.source} is not pinned by digest`);
  const { copyInCell } = await import("../cells/coordinator");
  // The repository in the cell's own Zot: the source with whatever registry it was named on taken off.
  const first = input.source.split("/")[0];
  const source = /[.:]/.test(first) || first === "localhost" ? input.source.slice(first.length + 1) : input.source;
  const copied = await copyInCell({ clientId: input.clientId, source, target: input.target, tags: input.tags, credential: input.credential });
  if (copied.digest && copied.digest !== digest) throw new Error(`${input.source} reached ${input.target} as ${copied.digest}`);
  return { digest, output: copied.output };
}
