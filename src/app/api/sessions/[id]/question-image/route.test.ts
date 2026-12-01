import { describe, expect, it, vi } from "vitest";
import { STORED_FILE_CSP } from "@/lib/stored-file-headers";

vi.mock("@/lib/live-sessions", () => ({
  liveSessions: { get: () => ({ grillState: { current: { question: "Which?", image: "/tmp/x.png" }, upcoming: [] } }) },
}));
vi.mock("@/lib/asset-ingest", () => ({
  AssetRefused: class extends Error {},
  readQuestionImage: async () => ({ name: "x.png", mediaType: "image/png", bytes: Buffer.from("png") }),
}));

const { GET } = await import("./route");

/** A live card's picture never runs as script on the board's origin (AFK-843). */
describe("GET /api/sessions/[id]/question-image", () => {
  it("serves the picture inline, sandboxed and unsniffed", async () => {
    const res = await GET(new Request("http://x/api/sessions/s/question-image?q=Which%3F"), { params: Promise.resolve({ id: "s" }) });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toBe(`inline; filename="x.png"`);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe(STORED_FILE_CSP);
  });
});
