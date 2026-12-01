import { existsSync, lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { safePath } from "./tar-text";

/**
 * What a Debian package installed, passed over by the release-image scan
 * (AFK-12416) as the package's, public where Debian publishes it: each path
 * the dpkg `.list` files of a platform's own layers name, and debconf's
 * cache, taken out of those layers once they are read.
 */

const DPKG_INFO = "var/lib/dpkg/info";
/** debconf's cache of the packages' templates and answers, which no `.list` names. */
const DEBCONF = "var/cache/debconf";

/** The names in a directory of a layer, or none where it has no such directory. */
const namesIn = (dir: string) => (existsSync(/*turbopackIgnore: true*/ dir) ? readdirSync(/*turbopackIgnore: true*/ dir) : []);

/** The paths one layer's dpkg `.list` files name, each only inside the layer, as a tar's are read (`safePath`): a list never sends a removal outside it. */
function listedIn(layer: string): string[] {
  const info = path.join(/*turbopackIgnore: true*/ layer, DPKG_INFO);
  const lists = namesIn(info).filter((n) => n.endsWith(".list"));
  return lists.flatMap((f) => readFileSync(/*turbopackIgnore: true*/ path.join(info, f), "utf8").split("\n").flatMap((line) => safePath(line) ?? []));
}

/** Each path the dpkg `.list` files of `keys`' layers name, as a layer's own path, and debconf's cache. */
function packagedPaths(layers: string, keys: string[]): Set<string> {
  const out = new Set<string>();
  for (const key of keys) {
    const layer = path.join(/*turbopackIgnore: true*/ layers, key);
    for (const f of namesIn(path.join(/*turbopackIgnore: true*/ layer, DEBCONF))) out.add(`${DEBCONF}/${f}`);
    for (const p of listedIn(layer)) out.add(p);
  }
  return out;
}

/** Whether `file` is a regular file, which it removes; never a directory or a link. */
function removedFile(file: string): boolean {
  if (!lstatSync(/*turbopackIgnore: true*/ file, { throwIfNoEntry: false })?.isFile()) return false;
  rmSync(/*turbopackIgnore: true*/ file);
  return true;
}

/** Take each file a Debian package installed out of `keys`' layers; answers how many went. */
export function passPackaged(layers: string, keys: string[]): number {
  let n = 0;
  for (const p of packagedPaths(layers, keys)) for (const key of keys) if (removedFile(path.join(/*turbopackIgnore: true*/ layers, key, p))) n++;
  return n;
}
