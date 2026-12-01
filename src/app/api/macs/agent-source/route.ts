import { installedVersion } from "@/lib/installs";
import { agentSource } from "@/lib/mac-service/coordinator";

export const dynamic = "force-dynamic";

/**
 * The Mac service's agent, one dependency-free file (AFK-646): what a Mac's
 * setup downloads, and what an agent fetches again when its hello says the
 * coordinator's is newer. Its version rides in a header, and the afk commit
 * this hub runs in another, as its install records it (`installedVersion`),
 * which a Mac host's upkeep follows (AFK-2892).
 */
export async function GET() {
  const { source, version } = agentSource();
  const commit = installedVersion();
  return new Response(source, { headers: { "content-type": "text/plain; charset=utf-8", "x-afk-agent-version": version, ...(commit ? { "x-afk-commit": commit } : {}) } });
}
