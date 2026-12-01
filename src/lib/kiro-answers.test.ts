import { describe, expect, it } from "vitest";
import { kiroAnswer, kiroKeepsBlob } from "./kiro-answers";

/** A tool's answer as the runner hears it from the hub, with the blocks given. */
const answer = (content: unknown[]) => JSON.stringify({ jsonrpc: "2.0", id: 7, result: { content } });

const PDF = Buffer.from("%PDF-1.4\n%%EOF\n", "latin1");

describe("a tool's answer on a Kiro session (AFK-10001)", () => {
  it("puts words naming a PDF, its size and what to ask for where kiro-cli would drop it", () => {
    const out = kiroAnswer(
      answer([
        { type: "text", text: '{"id":"d1"}' },
        { type: "resource", resource: { uri: "/api/designs/d1/pdf/2", mimeType: "application/pdf", blob: PDF.toString("base64") } },
      ]),
    );
    const rpc = JSON.parse(out!);
    expect(rpc).toMatchObject({ jsonrpc: "2.0", id: 7 });
    expect(rpc.result.content).toEqual([
      { type: "text", text: '{"id":"d1"}' },
      {
        type: "text",
        text:
          `/api/designs/d1/pdf/2 is a PDF of ${PDF.length} bytes, which this session can't read: kiro-cli passes no application/pdf in a tool's answer to the model. ` +
          "Ask the person to attach it to a message, or for its text, or for its pages as images.",
      },
    ]);
    expect(out).not.toContain(PDF.toString("base64"));
  });

  it("leaves an answer kiro-cli reads whole as it came: text, an image, and a blob it keeps", () => {
    expect(kiroAnswer(answer([{ type: "text", text: "a" }, { type: "image", data: "iVBO", mimeType: "image/png" }]))).toBeNull();
    expect(kiroAnswer(answer([{ type: "resource", resource: { uri: "x", mimeType: "image/png", blob: "iVBO" } }]))).toBeNull();
    expect(kiroAnswer(answer([{ type: "resource", resource: { uri: "x", mimeType: "text/plain", text: "hi" } }]))).toBeNull();
    expect(kiroAnswer(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -1, message: "no" } }))).toBeNull();
    expect(kiroAnswer("not json")).toBeNull();
  });

  it("keeps the types kiro-cli's parseResponseContent keeps", () => {
    expect(["image/webp", "text/csv", "application/json"].every(kiroKeepsBlob)).toBe(true);
    expect(["application/pdf", "application/zip", "audio/wav"].some(kiroKeepsBlob)).toBe(false);
  });
});
