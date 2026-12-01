import { describe, expect, it } from "vitest";
import { csvRecords, READ_CHARS, READ_ROWS, readReport } from "./report";

/** The reading's one CSV report, read strictly (AFK-10364): no name or content of a file forges a row. */

const row = (...fields: (string | number)[]) => fields.map((f) => `"${String(f).replaceAll('"', '""')}"`).join(",");
const fnRow = (path: string, name: string) => row("function", "head", path, name, 1, 2, 2, 1, 0, 0, 0, 0, 0, 1, 0, "");

describe("the reading's report", () => {
  it("keeps a newline, a comma and a doubled quote inside a quoted field", async () => {
    expect(await csvRecords('"a\nb","c,d","e""f"\n"g"\n')).toEqual([["a\nb", "c,d", 'e"f'], ["g"]]);
  });

  it("reads a file name carrying a newline and a forged row as one name, and finds one function", async () => {
    const forged = `x.ts\n${fnRow("x.ts", "forged")}\ny.ts`;
    const text = [fnRow(forged, "real"), row("end", 1)].join("\n") + "\n";
    const r = await readReport(text);
    if ("garbled" in r) throw new Error(r.garbled);
    expect(r.functions).toHaveLength(1);
    expect(r.functions[0]).toMatchObject({ path: forged, name: "real" });
  });

  it("refuses a report cut short, a row of no kind it writes, a field out of place and a quote astray", async () => {
    expect(await readReport(fnRow("a.ts", "f") + "\n")).toEqual({ garbled: "it has no end row, so it was cut short" });
    expect(await readReport([fnRow("a.ts", "f"), row("end", 2)].join("\n"))).toEqual({ garbled: "its end row counts 2 rows where 1 came before it" });
    expect(await readReport([row("verdict", "pass"), row("end", 1)].join("\n"))).toMatchObject({ garbled: expect.stringMatching(/of no kind/) });
    expect(await readReport([row("function", "head", "a.ts"), row("end", 1)].join("\n"))).toMatchObject({ garbled: expect.stringMatching(/has 3 fields, not 16/) });
    expect(await readReport([row("function", "side", "a.ts", "f", 1, 2, 2, 1, 0, 0, 0, 0, 0, 1, 0, ""), row("end", 1)].join("\n"))).toMatchObject({ garbled: expect.stringMatching(/neither base nor head/) });
    expect(await readReport([row("function", "head", "a.ts", "f", "x", 2, 2, 1, 0, 0, 0, 0, 0, 1, 0, ""), row("end", 1)].join("\n"))).toMatchObject({ garbled: expect.stringMatching(/isn't a count/) });
    expect(await readReport('"a"b,"c"\n"end","1"\n')).toMatchObject({ garbled: expect.stringMatching(/quoted field ends/) });
    expect(await readReport('a"b\n')).toMatchObject({ garbled: expect.stringMatching(/inside an unquoted field/) });
    expect(await readReport('"a\n')).toEqual({ garbled: "the text ends inside a quoted field" });
  });

  it("reads an empty figure as one lizard couldn't measure, a file's runs of asserts and a function's digests of its lines", async () => {
    const text = [row("file", "head", "a.rb", "ruby", 10, 1, "2.5000", 4, "4 2"), row("function", "head", "a.rb", "f", 1, 9, 9, 3, 4, 2, "", "", "", 1, 0, "0a1b2c3d4e5f 0a1b2c3d4e5f 99"), row("unread", "head", "x.sh"), row("error", "head", "b.ts", "not UTF-8"), row("end", 4)].join("\n");
    expect(await readReport(text)).toEqual({
      files: [{ side: "head", path: "a.rb", language: "ruby", lines: 10, functions: 1, averageComplexity: 2.5, cognitive: 4, assertionRuns: [4, 2] }],
      functions: [{ side: "head", path: "a.rb", name: "f", line: 1, endLine: 9, lines: 9, complexity: 3, cognitive: 4, arguments: 2, nesting: null, bumps: null, conditionOperators: null, returns: 1, isConstructor: false, digests: ["0a1b2c3d4e5f", "0a1b2c3d4e5f", "99"] }],
      unread: [{ side: "head", path: "x.sh" }],
      errors: [{ side: "head", path: "b.ts", why: "not UTF-8" }],
      duplicates: [],
    });
  });

  it("lets the server's thread go as it reads a report past a slice, by characters and by rows", async () => {
    // Counts the turns the loop takes while the read runs: none where the read holds the thread throughout.
    const turns = async (read: () => Promise<unknown>) => {
      let n = 0;
      let done = false;
      const tick = () => {
        if (done) return;
        n++;
        setImmediate(tick);
      };
      setImmediate(tick);
      await read();
      done = true;
      return n;
    };
    const long = row("error", "head", "a.ts", "x".repeat(READ_CHARS * 2));
    expect(await turns(() => csvRecords(`${long}\n`))).toBeGreaterThan(0);
    const rows = Array.from({ length: READ_ROWS * 2 }, () => row("unread", "head", "a.sh"));
    const many = [...rows, row("end", rows.length)].join("\n");
    expect(many.length).toBeLessThan(READ_CHARS);
    expect(await turns(() => readReport(many))).toBeGreaterThan(0);
  });
});
