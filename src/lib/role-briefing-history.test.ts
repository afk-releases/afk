import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createProduct, setProductRole } from "@/lib/store/bound/products";
import { createSession, getSession } from "@/lib/store/bound/sessions";
import { specFor } from "./session-specs";
import "./session-wire";

/*
 * AFK-10253: a role session's briefing, as the spec it is started from
 * renders it, names query_history only where the hub names a connection for
 * the role it reads as, and read_session in its words' place where it
 * doesn't. Read through `specFor`, the spec a revive or a start builds.
 */
describe("a role's briefing on a hub with no query_history connection", () => {
  it.each([
    ["security_lead", "query_history reads each stretch", "read_session reads each stretch"],
    ["tech_lead", "(query_history reads them)", "(read_session reads them in each Verify's session)"],
  ] as const)("names read_session and no query_history to the %s, and query_history once the hub names one", async (job, words, instead) => {
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const product = await createProduct(`Briefing ${job} ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, job, true);
    const briefing = async () => (await specFor((await getSession((await createSession("product", product.id, "A role", job)).id))!)).systemPromptAppend;

    vi.stubEnv("AFK_HISTORY_CLIENT_DB", "");
    const without = await briefing();
    expect(without).toContain(instead);
    expect(without).not.toContain("query_history");

    vi.stubEnv("AFK_HISTORY_CLIENT_DB", "postgres://history@replica.invalid/afk");
    const withHistory = await briefing();
    expect(withHistory).toContain(words);
  });
});
