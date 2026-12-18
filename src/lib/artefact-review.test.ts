import { describe, expect, it } from "vitest";
import { diagramFile, markdownStorage } from "./connections/confluence-markdown";
import { diagramsRefusal, lastsMs, placeWords, redactedPlaces, reviewFences, scanKey, scannedFiles } from "./artefact-review";
import { frameSend, isPng, MAX_DIAGRAM_BYTES, MAX_DIAGRAMS, MAX_HEADER_BYTES, PRINT_LINK_MS, readSend, SEND_BODY_MAX } from "./review-send";
import { makeRules, PATTERNS } from "./redaction";

/**
 * What a send of an artefact's version for review is checked against before
 * anything is written (AFK-14486, the Security standard's *Routes*): its
 * frame and its cap, one PNG per distinct fence by hash, the PNG signature,
 * 2 MiB each and 50 to a version, and afk's redaction rules naming a line,
 * never its value.
 */

const png = (size = 16) => {
  const b = new Uint8Array(size);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return b;
};

const fence = (body: string) => "```mermaid\n" + body + "\n```\n";
const TWO = `# Flow\n\n${fence("flowchart LR\n  a --> b")}\nText.\n\n- a list\n\n  ${fence("sequenceDiagram\n  accTitle: The handshake\n  a->>b: hi").replaceAll("\n", "\n  ")}`;

/** A send as the dialog makes one: each fence the read gave, drawn, under the hash it was given. */
function dialogSend(markdown: string, pngs = reviewFences(markdown).map(() => png())) {
  const fences = reviewFences(markdown);
  return frameSend({ version: 1, how: "link", days: 30, diagrams: fences.map((f, i) => ({ hash: f.hash, bytes: pngs[i].length })) }, pngs);
}

describe("an artefact version's diagrams (AFK-14486)", () => {
  it("names each fence by the converter's own hash, so the share page finds the PNG the dialog sent", () => {
    const fences = reviewFences(TWO);
    expect(fences).toHaveLength(2);
    // The storage body names each attachment by the same hash the send files its PNG under.
    const storage = markdownStorage(TWO);
    for (const f of fences) expect(storage).toContain(`ri:filename="${f.hash}.png"`);
    expect(fences[0].hash).toBe(diagramFile("flowchart LR\n  a --> b").replace(/\.png$/, ""));
    // Not the string react-markdown hands MermaidDiagram, which carries a trailing newline.
    expect(fences[0].hash).not.toBe(diagramFile("flowchart LR\n  a --> b\n").replace(/\.png$/, ""));
    expect(fences.map((f) => f.alt)).toEqual(["Diagram 1", "The handshake"]);
  });

  it("takes a fixture body through the dialog's path and the server's check", () => {
    const sent = readSend(dialogSend(TWO));
    if ("refused" in sent) throw new Error(sent.refused);
    expect(diagramsRefusal(reviewFences(TWO), sent.diagrams)).toBeNull();
  });

  it("files identical fences once, and refuses the same hash sent twice", () => {
    const twice = `${fence("flowchart LR\n  a --> b")}\nBetween.\n\n${fence("flowchart LR\n  a --> b")}`;
    const fences = reviewFences(twice);
    expect(fences).toHaveLength(1);
    expect(diagramsRefusal(fences, [{ hash: fences[0].hash, bytes: png() }])).toBeNull();
    expect(diagramsRefusal(fences, [{ hash: fences[0].hash, bytes: png() }, { hash: fences[0].hash, bytes: png() }])).toMatch(/sent twice/);
  });

  it("refuses the whole set where one is missing, extra, no PNG or past 2 MiB", () => {
    const fences = reviewFences(TWO);
    const [a, b] = fences;
    expect(diagramsRefusal(fences, [{ hash: a.hash, bytes: png() }])).toMatch(/The handshake wasn't sent/);
    expect(diagramsRefusal(fences, [{ hash: a.hash, bytes: png() }, { hash: b.hash, bytes: png() }, { hash: "f".repeat(64), bytes: png() }])).toMatch(/none of this version's/);
    expect(diagramsRefusal(fences, [{ hash: a.hash, bytes: png() }, { hash: b.hash, bytes: new TextEncoder().encode("<svg/> not a png") }])).toMatch(/isn't a PNG/);
    expect(diagramsRefusal(fences, [{ hash: a.hash, bytes: png(MAX_DIAGRAM_BYTES) }, { hash: b.hash, bytes: png() }])).toBeNull();
    expect(diagramsRefusal(fences, [{ hash: a.hash, bytes: png(MAX_DIAGRAM_BYTES + 1) }, { hash: b.hash, bytes: png() }])).toMatch(/past the 2097152 afk keeps/);
  });

  it("refuses a version past 50 diagrams, and sends one of 50", () => {
    const of = (n: number) => Array.from({ length: n }, (_, i) => fence(`flowchart LR\n  a${i} --> b`)).join("\n");
    const fifty = reviewFences(of(MAX_DIAGRAMS));
    expect(diagramsRefusal(fifty, fifty.map((f) => ({ hash: f.hash, bytes: png() })))).toBeNull();
    const more = reviewFences(of(MAX_DIAGRAMS + 1));
    expect(diagramsRefusal(more, more.map((f) => ({ hash: f.hash, bytes: png() })))).toMatch(/holds 51 diagrams, past the 50/);
  });

  it("reads a PNG by its signature alone", () => {
    expect(isPng(png())).toBe(true);
    expect(isPng(png().subarray(0, 8))).toBe(false);
    const jpeg = png();
    jpeg[0] = 0xff;
    expect(isPng(jpeg)).toBe(false);
  });
});

describe("a send's frame (AFK-14486)", () => {
  it("caps the body at the header and 50 PNGs of 2 MiB, raw", () => {
    expect(SEND_BODY_MAX).toBe(4 + MAX_HEADER_BYTES + 50 * 2 * 1024 * 1024);
  });

  it("refuses a header past its cap, before parsing it", () => {
    // A header that would parse, padded one byte past the cap.
    const json = JSON.stringify({ version: 1, how: "link", days: 30, diagrams: [] });
    const header = new TextEncoder().encode(json.padEnd(MAX_HEADER_BYTES + 1, " "));
    const body = new Uint8Array(4 + header.length);
    new DataView(body.buffer).setUint32(0, header.length);
    body.set(header, 4);
    expect(readSend(body)).toEqual({ refused: "the send's header is longer than afk takes" });
    expect(readSend(body.subarray(0, body.length - 1).map((b, i) => (i === 3 ? b - 1 : b)))).toMatchObject({ header: { version: 1 } });
  });

  it("refuses more or fewer bytes than the header names, a size past 2 MiB and more than 50 diagrams", () => {
    const fences = reviewFences(TWO);
    const header = { version: 1, how: "link" as const, days: 30, diagrams: fences.map((f) => ({ hash: f.hash, bytes: 16 })) };
    expect(readSend(frameSend(header, [png(), png(15)]))).toEqual({ refused: "the send holds fewer bytes than its header names" });
    expect(readSend(frameSend(header, [png(), png(17)]))).toEqual({ refused: "the send holds more bytes than its header names" });
    expect(readSend(frameSend({ ...header, diagrams: [{ hash: fences[0].hash, bytes: MAX_DIAGRAM_BYTES + 1 }] }, []))).toMatchObject({ refused: expect.stringMatching(/past the 2097152/) });
    const many = Array.from({ length: MAX_DIAGRAMS + 1 }, () => ({ hash: fences[0].hash, bytes: 0 }));
    expect(readSend(frameSend({ ...header, diagrams: many }, []))).toEqual({ refused: "a send carries at most 50 diagrams" });
  });

  it("lasts 30 days unless told otherwise, at most 90, and a print an hour", () => {
    const at = (days: unknown) => readSend(frameSend({ version: 1, how: "link", days, diagrams: [] } as never, []));
    expect(at(undefined)).toMatchObject({ header: { days: 30 } });
    expect(at(90)).toMatchObject({ header: { days: 90 } });
    expect(at(91)).toEqual({ refused: "a link lasts from a day to 90 days" });
    expect(at(0)).toEqual({ refused: "a link lasts from a day to 90 days" });
    expect(lastsMs("link", 30)).toBe(30 * 86_400_000);
    expect(lastsMs("print", 30)).toBe(PRINT_LINK_MS);
    expect(PRINT_LINK_MS).toBe(60 * 60_000);
  });
});

describe("afk's redaction rules over a version (AFK-14486)", () => {
  const rules = makeRules([], PATTERNS);
  const KEY = ["AKIA", "BOGUSBOGUS234567"].join("");

  it("names the line of the body, the title or the description a secret sits on, never the value", () => {
    const files = scannedFiles({ title: "Design", description: `Keys: ${KEY}`, content: `# Context\n\nPlain.\n\nThe key is ${KEY}.\n` });
    const places = redactedPlaces(files, rules);
    expect(places).toEqual(["the description", "line 5 of the body"]);
    expect(places.join(" ")).not.toContain(KEY);
  });

  it("finds nothing in a clean version", () => {
    expect(redactedPlaces(scannedFiles({ title: "Design", description: "", content: "# Context\n\nPlain words.\n" }), rules)).toEqual([]);
  });

  it("names a finding of gitleaks' by the same words", () => {
    expect(placeWords("body.md", 12)).toBe("line 12 of the body");
    expect(placeWords("./head.txt", 1)).toBe("the title");
    expect(placeWords("head.txt", 2)).toBe("the description");
  });

  it("keys a scan by the version's own words", () => {
    const files = scannedFiles({ title: "T", description: "", content: "a" });
    expect(scanKey("d", 1, files)).toBe(scanKey("d", 1, scannedFiles({ title: "T", description: "", content: "a" })));
    expect(scanKey("d", 1, files)).not.toBe(scanKey("d", 2, files));
    expect(scanKey("d", 1, files)).not.toBe(scanKey("d", 1, scannedFiles({ title: "T", description: "", content: "b" })));
  });
});
