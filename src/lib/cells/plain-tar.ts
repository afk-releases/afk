/**
 * Plain files, flat, as a ustar archive, which a check pod's `tree`
 * container unpacks as it unpacks a candidate's tree: afk's kit for a record
 * run (AFK-3519) and a landing's changed paths (AFK-3257). Written here
 * rather than by a `tar` binary, so no extended header a busybox tar would
 * unpack as a file ever goes in. A name past ustar's 99 bytes is left out.
 */
export function plainTar(files: { name: string; data: Buffer; mtimeMs: number }[]): Buffer {
  const blocks: Buffer[] = [];
  for (const { name, data, mtimeMs } of files) {
    if (Buffer.byteLength(name) > 99) continue;
    const h = Buffer.alloc(512);
    h.write(name, 0, "utf8");
    h.write("0000444\0", 100);
    h.write("0000000\0", 108);
    h.write("0000000\0", 116);
    h.write(data.length.toString(8).padStart(11, "0") + "\0", 124);
    h.write(Math.floor(mtimeMs / 1000).toString(8).padStart(11, "0") + "\0", 136);
    h.write("        ", 148);
    h.write("0", 156);
    h.write("ustar\0", 257);
    h.write("00", 263);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}
