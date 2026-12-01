import { describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import path from "node:path";
import { PERSON_HEADER } from "@/lib/sign-in";
import { movedRecordFile } from "@/lib/moved-files";
import { SECRETS_DIR } from "@/lib/repo-path";

const { GET, POST } = await import("./route");

/**
 * *Secret files left on afk-home* (AFK-10955): a person's alone. This store
 * is no hub, so the one person is the Mac's, and no OpenBao answers, so no
 * file reads back and none may be deleted.
 */

const as = (who: string | null): Record<string, string> => (who ? { [PERSON_HEADER]: who } : {});
const list = (who: string | null = null) => GET(new Request("http://x/api/moved-files", { headers: as(who) }));
const remove = (file: unknown, who: string | null = null) =>
  POST(new Request("http://x/api/moved-files", { method: "POST", headers: { "Content-Type": "application/json", ...as(who) }, body: JSON.stringify({ file }) }));

describe("/api/moved-files", () => {
  const file = path.join(SECRETS_DIR, "delivery", "route-client", "left.json");

  it("refuses every machine, a session's runner and a driver among them, to list or delete", async () => {
    for (const who of ["runner:abc", "driver:somehost", "mac:m1", "cell:c1", "probe", "joining"]) {
      expect((await list(who)).status).toBe(403);
      expect((await remove(file, who)).status).toBe(403);
    }
  });

  it("lists a file the record names, and deletes none that doesn't read back from OpenBao", async () => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ token: "bogus" }), { mode: 0o600 });
    writeFileSync(
      movedRecordFile(),
      JSON.stringify({ at: "2026-11-26T22:24:38.000Z", files: [file], failed: [], moved: [{ file, what: "delivery secret left of client route-client", movedAt: "2026-11-26T22:24:38.000Z", to: { mount: "delivery", kvPath: "board/clients/route-client/left", reads: "fields" } }] }),
      { mode: 0o600 },
    );
    try {
      expect(await (await list("loopback")).json()).toEqual({
        files: [{ file, what: "delivery secret left of client route-client", movedAt: "2026-11-26T22:24:38.000Z", deletable: false, why: "this afk is not on OpenBao" }],
      });
      const refused = await remove(file, "loopback");
      expect(refused.status).toBe(409);
      expect((await refused.json()).error).toBe("afk won't delete it: this afk is not on OpenBao");
      expect(existsSync(file)).toBe(true);
      expect((await remove("/etc/passwd", "loopback")).status).toBe(409);
      expect((await remove("", "loopback")).status).toBe(400);
    } finally {
      rmSync(path.dirname(file), { recursive: true, force: true });
      rmSync(movedRecordFile(), { force: true });
    }
  });
});
