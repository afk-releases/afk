// The hub's server tree for one platform (AFK-12417). The image's build stage
// runs `next build` once, on the builder's own platform, over an install
// holding every architecture's optional packages (sharp, its libvips, the
// agent SDK's binary), so neither platform builds Next under emulation. This
// runs on the builder's platform too, once per target, over a copy of the
// standalone tree:
// - each package whose package.json `cpu` leaves out the target's is taken
//   out, with the links left pointing at it;
// - node-pty's binding, which has no Linux prebuild and is compiled at
//   install, is replaced by the one the image's `pty` stage compiled on the
//   target's platform;
// - every ELF file left must be for the target's machine, or it fails, so a
//   binary of the builder's own never reaches the other platform's image.
//
//   node images/hub/natives.mjs <arm64|amd64> <standalone dir> <node-pty build/Release dir>
//
// Plain Node with no dependencies, as build-memory.mjs is.
import { closeSync, cpSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Each Docker TARGETARCH this builds for: Node's name for it, and the ELF header's e_machine. */
export const TARGETS = {
  arm64: { node: "arm64", machine: 183 },
  amd64: { node: "x64", machine: 62 },
};

/** Whether a package.json's `cpu` takes Node's arch `node`, as npm and pnpm read it: absent takes all, `!x` refuses x. */
export function takesCpu(cpu, node) {
  if (!Array.isArray(cpu) || cpu.length === 0) return true;
  if (cpu.includes(`!${node}`)) return false;
  const allowed = cpu.filter((c) => !c.startsWith("!"));
  return allowed.length === 0 || allowed.includes(node);
}

/** Every entry under `dir`, depth first, as its path and Dirent: real directories are walked, links never followed. */
function* entries(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    yield [p, entry];
    if (entry.isDirectory()) yield* entries(p);
  }
}

/** Whether `dir` sits where a package does: straight under a `node_modules`, or under a `@scope` there. */
function inNodeModules(dir) {
  const parent = path.dirname(dir);
  if (path.basename(parent).startsWith("@")) return path.basename(path.dirname(parent)) === "node_modules";
  return path.basename(parent) === "node_modules";
}

/** The real directories under `root` that `keep` takes. */
function dirsWhere(root, keep) {
  const out = [];
  for (const [p, entry] of entries(root)) if (entry.isDirectory() && keep(p)) out.push(p);
  return out;
}

/** Every real package directory in a tree, in pnpm's `.pnpm/<entry>/node_modules/` and npm's nested `node_modules/` alike. */
export function packageDirs(root) {
  return dirsWhere(root, (dir) => inNodeModules(dir) && existsSync(path.join(dir, "package.json")));
}

/** Each real `node_modules/node-pty` directory under `root` that holds a compiled binding. */
export function ptyDirs(root) {
  const isPty = (dir) => path.basename(dir) === "node-pty" && inNodeModules(dir);
  return dirsWhere(root, (dir) => isPty(dir) && existsSync(path.join(dir, "build", "Release", "pty.node")));
}

/** The links under `root` whose target is gone. */
function deadLinks(root) {
  const out = [];
  for (const [p, entry] of entries(root)) if (entry.isSymbolicLink() && !existsSync(p)) out.push(p);
  return out;
}

/** The ELF machine of a file, or null where it is no ELF file. Reads its first 20 bytes alone. */
export function elfMachine(file) {
  const head = Buffer.alloc(20);
  const fd = openSync(file, "r");
  let read;
  try {
    read = readSync(fd, head, 0, 20, 0);
  } finally {
    closeSync(fd);
  }
  if (read < 20 || head.readUInt32BE(0) !== 0x7f454c46) return null;
  // EI_DATA at byte 5: 1 is little-endian, 2 big-endian.
  return head[5] === 2 ? head.readUInt16BE(18) : head.readUInt16LE(18);
}

/** Every regular file under `root` that is an ELF file for a machine other than `machine`, by its path from `root`. */
export function foreignElves(root, machine) {
  const out = [];
  for (const [p, entry] of entries(root)) {
    const m = entry.isFile() ? elfMachine(p) : null;
    if (m !== null && m !== machine) out.push(`${path.relative(root, p)} (e_machine ${m})`);
  }
  return out;
}

/** Takes out each package whose `cpu` leaves out Node's arch `node`, and the links left pointing at one, answering their names. */
function dropOtherCpus(root, node) {
  const dropped = [];
  for (const dir of packageDirs(root)) {
    // A package nested in one already taken out is gone with it.
    if (!existsSync(dir)) continue;
    const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
    if (takesCpu(pkg.cpu, node)) continue;
    rmSync(dir, { recursive: true, force: true });
    dropped.push(`${pkg.name}@${pkg.version}`);
  }
  for (const link of deadLinks(root)) rmSync(link, { force: true });
  return dropped.sort();
}

/** The line saying which packages were taken out. */
function droppedLine(dropped) {
  if (dropped.length === 0) return "dropped 0 packages for another cpu";
  return `dropped ${dropped.length} package${dropped.length === 1 ? "" : "s"} for another cpu: ${dropped.join(", ")}`;
}

/** Replaces each node-pty build/Release in the tree with `ptyRelease`, answering a line for each. */
function swapPty(root, ptyRelease, targetArch) {
  // The trace carries node-pty's build/Release and none of its package.json, so it is found by its binding.
  const ptys = ptyDirs(root);
  if (ptys.length === 0) throw new Error("node-pty's binding is not in the server's tree, so there is none to swap");
  if (!existsSync(path.join(ptyRelease, "pty.node"))) throw new Error(`${ptyRelease} holds no pty.node compiled for ${targetArch}`);
  return ptys.map((dir) => {
    const release = path.join(dir, "build", "Release");
    rmSync(release, { recursive: true, force: true });
    cpSync(ptyRelease, release, { recursive: true });
    return `node-pty's binding is ${targetArch}'s: ${path.relative(root, release)}`;
  });
}

/**
 * Make the standalone tree at `root` the target's, answering what it did as
 * lines. Throws where node-pty's binding can't be swapped or an ELF file for
 * another machine is left.
 */
export function forTarget(targetArch, root, ptyRelease) {
  const target = TARGETS[targetArch];
  if (!target) throw new Error(`no hub image for ${targetArch}: afk builds it for ${Object.keys(TARGETS).join(" and ")}`);
  const lines = [droppedLine(dropOtherCpus(root, target.node)), ...swapPty(root, ptyRelease, targetArch)];
  const foreign = foreignElves(root, target.machine);
  if (foreign.length > 0) throw new Error(`the server's tree for ${targetArch} holds ELF files for another machine:\n${foreign.join("\n")}`);
  return [...lines, `every ELF file is for ${targetArch}`];
}

/** The command line: prints each line, or the failure and exits 1, or the usage and exits 2. */
function main(args) {
  if (args.length !== 3 || !lstatSync(args[1]).isDirectory()) {
    console.error("usage: node images/hub/natives.mjs <arm64|amd64> <standalone dir> <node-pty build/Release dir>");
    process.exit(2);
  }
  try {
    for (const line of forTarget(...args)) console.log(`afk hub natives: ${line}`);
  } catch (e) {
    console.error(`afk hub natives: ${e.message}`);
    process.exit(1);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
