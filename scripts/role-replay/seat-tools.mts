// Every seat's served harness tools as tools/list gives them, off afk's own catalogue on an in-memory store:
//   HARNESS_DB=pglite: AFK_HOME=<a home of its own> env -u AFK_URL -u AFK_SESSION_ID npx tsx seat-tools.mts > seat-tools.json
import { join } from "node:path";
const R = process.env.RR_AFK ?? join(import.meta.dirname, "..", "..");
const { everySurface } = await import(join(R, "src/lib/tools/whole-catalogue.ts"));
const { z } = await import(join(R, "node_modules/zod/index.js"));
const out: Record<string, unknown[]> = {};
for (const { surface, tool } of await everySurface()) {
  const t = tool as unknown as { name: string; description: string; schema: Record<string, unknown> };
  (out[surface] ??= []).push({ name: t.name, description: t.description, inputSchema: z.toJSONSchema(z.object(t.schema as never)) });
}
process.stdout.write(JSON.stringify(out));
