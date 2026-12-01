/**
 * Geist's advances, as `src/lib/title-cut.ts` holds them (AFK-5950): read
 * from `design-fonts/Geist.woff2`'s hmtx through its cmap, at the font's
 * default instance (weight 400, the titles' weight), in thousandths of an em.
 * Prints `ASCII` (U+0020 to U+007E) and `OTHERS` to paste over the module's.
 *
 *   npx tsx scripts/geist-advances.mts [design-fonts/Geist.woff2]
 */
import { readFileSync } from "node:fs";
import { brotliDecompressSync } from "node:zlib";

/** WOFF2's known-table tags, by the index its flags byte gives (the spec's table 3). */
const KNOWN = [
  "cmap", "head", "hhea", "hmtx", "maxp", "name", "OS/2", "post", "cvt ", "fpgm", "glyf", "loca", "prep", "CFF ", "VORG", "EBDT",
  "EBLC", "gasp", "hdmx", "kern", "LTSH", "PCLT", "VDMX", "vhea", "vmtx", "BASE", "GDEF", "GPOS", "GSUB", "EBSC", "JSTF", "MATH",
  "CBDT", "CBLC", "COLR", "CPAL", "SVG ", "sbix", "acnt", "avar", "bdat", "bloc", "bsln", "cvar", "fdsc", "feat", "fmtx", "fvar",
  "gvar", "hsty", "just", "lcar", "mort", "morx", "opbd", "prop", "trak", "Zapf", "Silf", "Glat", "Gloc", "Feat", "Sill",
];

/** A WOFF2 file's tables, by tag: its directory read, its one Brotli stream unpacked. */
function tables(path: string): Record<string, Buffer> {
  const file = readFileSync(path);
  let at = 48; // past the header
  const base128 = () => {
    let value = 0;
    for (let i = 0; i < 5; i++) {
      const byte = file[at++];
      value = value * 128 + (byte & 127);
      if (!(byte & 128)) return value;
    }
    throw new Error("a UIntBase128 longer than five bytes");
  };
  const entries: { tag: string; length: number }[] = [];
  for (let i = file.readUInt16BE(12); i > 0; i--) {
    const flags = file[at++];
    const tag = (flags & 63) === 63 ? file.toString("latin1", at, (at += 4)) : KNOWN[flags & 63];
    const version = flags >> 6;
    const original = base128();
    // glyf and loca are transformed unless version 3; every other table only at a version above 0.
    const transformed = tag === "glyf" || tag === "loca" ? version !== 3 : version !== 0;
    entries.push({ tag, length: transformed ? base128() : original });
  }
  const data = brotliDecompressSync(file.subarray(at, at + file.readUInt32BE(20)));
  const out: Record<string, Buffer> = {};
  let offset = 0;
  for (const { tag, length } of entries) {
    out[tag] = data.subarray(offset, offset + length);
    offset += length;
  }
  return out;
}

/** Each character's glyph, from the cmap's first format 4 subtable. */
function glyphs(cmap: Buffer): Map<number, number> {
  const map = new Map<number, number>();
  for (let i = 0; i < cmap.readUInt16BE(2) && map.size === 0; i++) {
    const table = cmap.readUInt32BE(8 + 8 * i);
    if (cmap.readUInt16BE(table) !== 4) continue;
    const segments = cmap.readUInt16BE(table + 6) / 2;
    const ends = table + 14;
    const starts = ends + 2 * segments + 2;
    const deltas = starts + 2 * segments;
    const ranges = deltas + 2 * segments;
    for (let s = 0; s < segments; s++) {
      const start = cmap.readUInt16BE(starts + 2 * s);
      const end = cmap.readUInt16BE(ends + 2 * s);
      const delta = cmap.readInt16BE(deltas + 2 * s);
      const range = cmap.readUInt16BE(ranges + 2 * s);
      for (let ch = start; ch <= end && ch !== 0xffff; ch++) {
        const index = range === 0 ? ch : cmap.readUInt16BE(ranges + 2 * s + range + 2 * (ch - start));
        const glyph = range !== 0 && index === 0 ? 0 : (index + delta) & 0xffff;
        if (glyph) map.set(ch, glyph);
      }
    }
  }
  return map;
}

const t = tables(process.argv[2] ?? "design-fonts/Geist.woff2");
const unitsPerEm = t.head.readUInt16BE(18);
const metrics = t.hhea.readUInt16BE(34);
const map = glyphs(t.cmap);
/** A character's advance, in thousandths of an em: past the last long metric, glyphs share its advance. */
const per = (ch: string) => Math.round((t.hmtx.readUInt16BE(4 * Math.min(map.get(ch.codePointAt(0)!) ?? 0, metrics - 1)) * 1000) / unitsPerEm);
const ascii = Array.from({ length: 0x7f - 0x20 }, (_, i) => per(String.fromCharCode(0x20 + i)));
console.log(`const ASCII = [${ascii.join(", ")}];`);
console.log(`const OTHERS = ${JSON.stringify(Object.fromEntries([..."…‘’“”–—·→×é"].map((ch) => [ch, per(ch)])))};`);
