import { z } from "zod";
import { getProduct } from "../store/bound/products";
import { getSession } from "../store/bound/sessions";
import { isPlatformProduct } from "../history/reach";
import { endAzureReaderLease, leaseAzureReader } from "../gateway/azure-reader";
import { defTool, type HarnessTool } from "../harness-tool";

/**
 * `azure_reads` (AFK-5537): afk's ops manager leases an hour's read of Dev
 * Squad's subscription, as Azure's reader (`gateway/azure-reader.ts`). It
 * refuses every other job and product.
 */
export function azureReadsTools(opts: { productId: string; sessionId: string }): HarnessTool[] {
  return [
    defTool(
      "azure_reads",
      "Lease an hour's read of the Azure subscription afk runs in, for this session (AFK-5537), as Azure's reader, a managed identity holding Reader on that subscription alone: its resources, activity log, quotas and month-to-date cost, never a write, a key or a Secret. Only afk's ops manager may call it. The hub trades the reader's federated token at Entra for an hour's Azure Resource Manager token, and your cell's gateway puts it in on management.azure.com for your session alone, so you hold no credential: `curl -s 'https://management.azure.com/subscriptions/<subscription>/...?api-version=...'` through your proxy as you reach anything else, with no authorization header of your own. The gateway lets through GET and HEAD under the subscription, and POST on its `providers/Microsoft.CostManagement/query` alone, and refuses anything else with a 403. `az` signs in by itself, so use curl. It lapses an hour after you lease it, or when your session ends or rests, whichever comes first: call again to renew it. It answers once the token is written, and your cell's gateway may take a minute or two to carry it. Returns the subscription, the host and when it lapses. `end: true` ends your lease now.",
      {
        end: z.boolean().optional().describe("End your lease now"),
      },
      async ({ end }) => {
        const session = await getSession(opts.sessionId);
        if (!session) throw new Error("this session is not known to afk");
        const product = await getProduct(opts.productId);
        const opsManager = session.job === "ops_manager" && session.altitude === "product" && session.attachId === opts.productId;
        if (!product || !isPlatformProduct(product) || !opsManager) throw new Error("only afk's ops manager reads Azure as its reader");
        if (end) return JSON.stringify({ ended: await endAzureReaderLease(product, opts.sessionId) });
        return JSON.stringify(await leaseAzureReader(product, opts.sessionId));
      },
    ),
  ];
}
