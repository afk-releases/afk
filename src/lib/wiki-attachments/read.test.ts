import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ATTACHMENT_SLOTS, SLOTS_BUSY, inSlot, parseCapWords, readAttachmentText, slotsNow, workerPath } from "./read";

/**
 * AFK-10338: every parse runs in a worker of its own, started from
 * `worker.mts` by Node's type stripping as the hub starts it from its build,
 * under `resourceLimits`, and terminated at its time cap (criterion 7); and
 * at most two downloads and parses run at once, the rest waiting their turn
 * (criterion 8).
 */

const fixture = (name: string) => new Uint8Array(readFileSync(path.join(__dirname, "..", "connections", "wiki-fixtures", name)));

describe("the worker (criterion 7)", () => {
  it("is the module beside this one, run from the tree the server runs from", () => {
    expect(workerPath()).toBe(path.join(process.cwd(), "src/lib/wiki-attachments/worker.mts"));
  });

  it("reads each kind in the worker, from `from`, at most `most` characters, with the whole text's length", async () => {
    const whole = await readAttachmentText({ bytes: fixture("design.docx"), kind: "docx", file: "design.docx", from: 0, most: 100_000 });
    expect(whole.text).toContain("| Hub | afk namespace |");
    expect(whole.length).toBe(whole.text.length);
    const tail = await readAttachmentText({ bytes: fixture("design.docx"), kind: "docx", file: "design.docx", from: 10, most: 20 });
    expect(tail).toEqual({ text: whole.text.slice(10, 30), length: whole.length });
    expect((await readAttachmentText({ bytes: fixture("design.drawio"), kind: "drawio", file: "d", from: 0, most: 100_000 })).text).toContain("- Hub -> afk-pg (reads and writes)");
    expect((await readAttachmentText({ bytes: fixture("budget.xlsx"), kind: "xlsx", file: "b", from: 0, most: 100_000 })).text).toContain("Item | Cost");
    expect((await readAttachmentText({ bytes: fixture("deck.pptx"), kind: "pptx", file: "deck.pptx", from: 0, most: 100_000 })).text).toContain("## Slide 2\n\nWhat shipped");
  });

  it("answers a refusal from the worker in its words", async () => {
    await expect(readAttachmentText({ bytes: new Uint8Array(Buffer.from("not a zip")), kind: "docx", file: "x.docx", from: 0, most: 10 })).rejects.toThrow("afk couldn't read x.docx: it isn't a zip afk can read.");
  });

  it("takes a view onto a larger buffer without handing the worker the rest of it", async () => {
    const big = Buffer.from("secret|hello world");
    const view = new Uint8Array(big.buffer, big.byteOffset + 7, 11);
    expect((await readAttachmentText({ bytes: view, kind: "text", file: "a.txt", from: 0, most: 100 })).text).toBe("hello world");
  });

  it("terminates the worker at its cap", async () => {
    await expect(readAttachmentText({ bytes: fixture("budget.xlsx"), kind: "xlsx", file: "budget.xlsx", from: 0, most: 10 }, 1)).rejects.toThrow(parseCapWords("budget.xlsx", 1));
    expect(parseCapWords("budget.xlsx")).toBe("afk stopped reading budget.xlsx after 20 s.");
    // A cap that is what is left of a longer bound names that bound (AFK-14763).
    await expect(readAttachmentText({ bytes: fixture("budget.xlsx"), kind: "xlsx", file: "budget.xlsx", from: 0, most: 10 }, 1, 256, 6_000)).rejects.toThrow("afk stopped reading budget.xlsx after 6 s.");
  });

  it("ends a worker that outgrows its heap in the memory words", async () => {
    // A workbook whose shared strings hold more text than an 8 MB heap.
    const { deflateRawSync } = await import("node:zlib");
    const strings = `<sst>${Array.from({ length: 200_000 }, (_, i) => `<si><t>string number ${i} of many</t></si>`).join("")}</sst>`;
    const parts: Record<string, string> = { "xl/workbook.xml": "<workbook><sheets/></workbook>", "xl/sharedStrings.xml": strings };
    const local: Buffer[] = [];
    const central: Buffer[] = [];
    let at = 0;
    for (const [name, text] of Object.entries(parts)) {
      const data = Buffer.from(text);
      const packed = deflateRawSync(data);
      const n = Buffer.from(name);
      const l = Buffer.alloc(30);
      l.writeUInt32LE(0x04034b50, 0);
      l.writeUInt16LE(n.length, 26);
      const c = Buffer.alloc(46);
      c.writeUInt32LE(0x02014b50, 0);
      c.writeUInt16LE(8, 10);
      c.writeUInt32LE(packed.length, 20);
      c.writeUInt32LE(data.length, 24);
      c.writeUInt16LE(n.length, 28);
      c.writeUInt32LE(at, 42);
      local.push(l, n, packed);
      central.push(c, n);
      at += 30 + n.length + packed.length;
    }
    const dir = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(2, 10);
    end.writeUInt32LE(dir.length, 12);
    end.writeUInt32LE(at, 16);
    const bytes = new Uint8Array(Buffer.concat([...local, dir, end]));
    await expect(readAttachmentText({ bytes, kind: "xlsx", file: "wide.xlsx", from: 0, most: 10 }, 20_000, 8)).rejects.toThrow(
      "afk stopped reading wide.xlsx: it needed more memory than afk gives one file.",
    );
  }, 30_000);
});

describe("the server's two slots (criterion 8)", () => {
  it("runs two at once, the rest waiting their turn in order", async () => {
    const order: string[] = [];
    const gates: (() => void)[] = [];
    const held = (name: string) => inSlot(() => new Promise<void>((resolve) => gates.push(() => (order.push(name), resolve()))));
    const runs = [held("a"), held("b"), held("c"), held("d")];
    await new Promise((r) => setTimeout(r, 10));
    expect(slotsNow()).toEqual({ busy: ATTACHMENT_SLOTS, waiting: 2 });
    expect(gates).toHaveLength(2);
    gates[1]();
    await new Promise((r) => setTimeout(r, 10));
    // b's slot went to c, the first in line, and nothing else started.
    expect(gates).toHaveLength(3);
    expect(slotsNow()).toEqual({ busy: 2, waiting: 1 });
    gates[0]();
    gates[2]();
    await new Promise((r) => setTimeout(r, 10));
    gates[3]();
    await Promise.all(runs);
    expect(order).toEqual(["b", "a", "c", "d"]);
    expect(slotsNow()).toEqual({ busy: 0, waiting: 0 });
  });

  it("refuses a call that waits past its bound, and frees a slot a failed call held", async () => {
    let free!: () => void;
    const hold = new Promise<void>((r) => (free = r));
    const a = inSlot(() => hold);
    const b = inSlot(() => Promise.reject(new Error("download failed")));
    await expect(b).rejects.toThrow("download failed");
    const c = inSlot(() => hold);
    await expect(inSlot(async () => "never", 20)).rejects.toThrow(SLOTS_BUSY);
    expect(slotsNow()).toEqual({ busy: 2, waiting: 0 });
    free();
    await Promise.all([a, c]);
    expect(slotsNow()).toEqual({ busy: 0, waiting: 0 });
    expect(SLOTS_BUSY).toBe("afk is reading two other attachments; try again in a minute.");
  });
});
