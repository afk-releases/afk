import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { STORED_FILE_CSP } from "@/lib/stored-file-headers";

const file = vi.hoisted(() => ({ path: "" }));
vi.mock("@/lib/store/bound/decks", () => ({
  slideClipFile: async () => ({ deckId: "d", file: "s.mp4" }),
}));
vi.mock("@/lib/repo-path", () => ({ clipPath: () => file.path }));

const { GET } = await import("./route");

/** A slide's clip never runs as script on the board's origin (AFK-843). */
describe("GET /api/slides/[id]/clip", () => {
  it("serves the clip inline as video, sandboxed and unsniffed, whole or ranged", async () => {
    file.path = join(mkdtempSync(join(tmpdir(), "clip-")), "s.mp4");
    writeFileSync(file.path, "0123456789");
    for (const range of [undefined, "bytes=0-1"]) {
      const req = new Request("http://x/api/slides/s/clip", { headers: range ? { range } : {} });
      const res = await GET(req, { params: Promise.resolve({ id: "s" }) });
      expect(res.headers.get("content-type")).toBe("video/mp4");
      expect(res.headers.get("content-disposition")).toBe("inline");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("content-security-policy")).toBe(STORED_FILE_CSP);
    }
  });
});
