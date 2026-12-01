import { z } from "zod";
import { AFK_TOOL_IMPLS } from ".";
import type { AfkTool } from "./types";

const NEEDS: Record<AfkTool["needs"], string> = {
  kubernetes: "a kubernetes step, reached as a command tool's is",
  terraform: "a terraform or terraform-job step",
  tfc: "a terraform (Terraform Cloud) step",
  anywhere: "any step name",
};

const CREDENTIAL: Record<AfkTool["credential"], string> = {
  scoped: "a scoped credential (a kubeconfig; a Terraform Cloud token of the product's own), null only where the step runs on afk's own access",
  required: "a delivery secret it signs with",
  own: "null: afk's own access, and only where the step runs on it",
};

/** afk's own tools, one paragraph each, as set_tool's description gives them. */
export const AFK_TOOL_GUIDE = Object.values(AFK_TOOL_IMPLS)
  .map((t) => {
    const tool = t as unknown as AfkTool<unknown>;
    const schema = z.toJSONSchema(tool.config as z.ZodType, { io: "input" }) as { properties?: Record<string, { description?: string }> };
    const config = Object.entries(schema.properties ?? {}).map(([k, v]) => `${k}${v.description ? ` (${v.description})` : ""}`);
    const args = Object.keys(tool.args({} as never)).join(", ");
    const helm = tool.helm ? ", or a helm step whose declaration names the namespace and a credential of its own, never the one it is delivered with" : "";
    return `- ${tool.name}: ${tool.summary} On ${NEEDS[tool.needs]}${helm}; credential: ${CREDENTIAL[tool.credential]}. Config: ${config.join("; ") || "none"}.${args ? ` Arguments: ${args}.` : ""}`;
  })
  .join("\n");
