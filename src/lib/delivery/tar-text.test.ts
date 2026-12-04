import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { safePath, SNIFF, TarText, unescapePath } from "./tar-text";

const LONG = `deep/${"d".repeat(120)}/file.txt`;

/** A tar of a tree holding text, a binary, a long path, a whiteout and a link, in `format`. */
function tarOf(format: "gnu" | "pax" | "ustar"): Buffer {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-tar-"));
  const put = (p: string, body: string | Buffer) => {
    mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    writeFileSync(path.join(dir, p), body);
  };
  put("etc/app.conf", "host = example.test\n");
  put("bin/tool", Buffer.concat([Buffer.from("ELF"), Buffer.alloc(10), Buffer.from("text after a NUL")]));
  put("big.txt", "x".repeat(SNIFF * 3));
  put("etc/.wh.old.conf", "");
  symlinkSync("app.conf", path.join(dir, "etc/link.conf"));
  const names = ["etc", "bin", "big.txt"];
  if (format !== "ustar") {
    put(LONG, "long\n");
    names.push("deep");
  }
  return execFileSync("tar", ["-c", `--format=${format}`, "-C", dir, "--sort=name", ...names], { cwd: dir });
}

/** `tar` fed to a reader `size` bytes at a time. */
function read(tar: Buffer, size: number) {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-tar-out-"));
  const t = new TarText(dir);
  for (let at = 0; at < tar.length; at += size) t.write(tar.subarray(at, at + size));
  return { dir, count: t.end() };
}

describe("a layer's text files, read from its tar as it streams (AFK-12416)", () => {
  for (const format of ["gnu", "pax", "ustar"] as const) {
    it(`writes each text file at its path and passes the rest over, from a ${format} tar in any size of piece`, () => {
      for (const size of [1, 511, 4096, 1 << 20]) {
        const { dir, count } = read(tarOf(format), size);
        expect(readFileSync(path.join(dir, "etc/app.conf"), "utf8")).toBe("host = example.test\n");
        expect(readFileSync(path.join(dir, "big.txt"), "utf8")).toHaveLength(SNIFF * 3);
        expect(existsSync(path.join(dir, "bin/tool"))).toBe(false);
        expect(existsSync(path.join(dir, "etc/link.conf"))).toBe(false);
        expect(existsSync(path.join(dir, "etc/.wh.old.conf"))).toBe(false);
        if (format !== "ustar") expect(readFileSync(path.join(dir, LONG), "utf8")).toBe("long\n");
        expect(count).toMatchObject({ binary: 1, text: format === "ustar" ? 2 : 3 });
      }
    });
  }

  it("refuses a tar cut short, which would otherwise pass as clean", () => {
    const tar = tarOf("gnu");
    const big = tar.indexOf("x".repeat(512));
    expect(() => read(tar.subarray(0, big + 100), 4096)).toThrow(/ends inside an entry/);
    expect(() => read(tar.subarray(0, 512 + 100), 4096)).toThrow(/ends before its end-of-archive blocks/);
  });

  it("keeps every path inside its directory", () => {
    expect(safePath("./usr/lib/x")).toBe("usr/lib/x");
    expect(safePath("/etc/x")).toBe("etc/x");
    expect(safePath("a/../../etc/passwd")).toBeNull();
    expect(safePath("etc/.wh..wh..opq")).toBeNull();
    expect(safePath("./")).toBeNull();
  });

  it("writes every name git would leave out under a name it indexes, and gives the layer's path back", () => {
    for (const name of ["opt/y/.git/config", "opt/y/.GIT/HEAD", "opt/GIT~1/x", "opt/.git./x", "opt/a~afk/b"]) {
      const written = safePath(name)!;
      expect(written.split("/").some((p) => /^(\.git|git~1)[. ]*$/i.test(p))).toBe(false);
      expect(unescapePath(written)).toBe(name);
    }
    expect(safePath("opt/.gitignore")).toBe("opt/.gitignore");
  });
});
