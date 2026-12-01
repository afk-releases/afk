import { describe, expect, it, vi } from "vitest";
import { STORED_FILE_CSP } from "@/lib/stored-file-headers";

const image = vi.hoisted(() => ({ current: { name: "x.png", mediaType: "image/png", bytes: Buffer.from("png") } }));
vi.mock("@/lib/store/bound/deferred-questions", () => ({
  deferredQuestionImage: async () => image.current,
}));

const { GET } = await import("./route");

/** A stored card's picture never runs as script on the board's origin (AFK-843). */
describe("GET /api/questions/[id]/image", () => {
  it("serves a picture inline, sandboxed and unsniffed", async () => {
    const res = await GET(new Request("http://x/api/questions/q/image"), { params: Promise.resolve({ id: "q" }) });
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("content-disposition")).toBe(`inline; filename="x.png"`);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe(STORED_FILE_CSP);
  });

  it("hands anything but a passive image over as a download", async () => {
    image.current = { name: "x.svg", mediaType: "image/svg+xml", bytes: Buffer.from("<svg/>") };
    const res = await GET(new Request("http://x/api/questions/q/image"), { params: Promise.resolve({ id: "q" }) });
    expect(res.headers.get("content-disposition")).toBe(`attachment; filename="x.svg"`);
  });
});
