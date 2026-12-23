import { execFileSync } from "node:child_process";
import fs, { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { keepWriting, loadersOf, RECORD_ENV, RECORD_FILE_ENV, RECORD_ROOT_ENV, recordPath, recordsIn, repoPath, writeQuietly, writeRecord, type Recorded } from "./read-recorder.mts";
import { dirsScriptNames, isEsbuildService, untracedOf, withPreload, wordsOf } from "./read-recorder-children.mts";
import { breachesOf } from "../../scripts/suite-select/enforce.mts";

const PRELOAD = fileURLToPath(new URL("./read-recorder-preload.mjs", import.meta.url));
const RECORDER = fileURLToPath(new URL("./read-recorder.mts", import.meta.url));

/** A repo of its own, its files written from `{ path: text }`. */
function repo(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), "afk-11877-"));
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    writeFileSync(path.join(root, p), text);
  }
  return root;
}

describe("the read recorder in a test file's process and its node children", () => {
  let root: string;
  let records: Recorded[];

  beforeAll(() => {
    root = repo({
      "data/a.txt": "a",
      "data/b.txt": "b",
      "data/c.txt": "c",
      "data/d.txt": "d",
      "data/e.txt": "e",
      "data/f.txt": "f",
      "data/g.txt": "g",
      "data/h.txt": "h",
      "data/i.txt": "i",
      "thread.mjs": 'import { readFileSync } from "node:fs";\nreadFileSync("data/i.txt");\n',
      "tree/one/x.txt": "x",
      "deploy/hub/values.yaml": "",
      "lib/mod.mjs": "export const m = 1;\n",
      "node_modules/pkg/index.js": "",
      "child.mjs": 'import { readFileSync } from "node:fs";\nreadFileSync("data/e.txt");\n',
      "scripts/run.sh": "#!/bin/sh\ncat deploy/hub/values.yaml >/dev/null\nls ./deploy\n",
      "main.mjs": `
        import fs from "node:fs";
        import { readFile } from "node:fs/promises";
        import { execFileSync, execSync } from "node:child_process";
        import { promisify } from "node:util";
        fs.readFileSync("data/a.txt");
        await readFile("data/b.txt");
        fs.statSync("data/c.txt");
        fs.realpathSync.native("data/g.txt");
        fs.existsSync("data/missing");
        fs.closeSync(fs.openSync("data/d.txt", "r"));
        fs.closeSync(fs.openSync("written.txt", "w"));
        fs.readdirSync("data");
        fs.readdirSync("tree", { recursive: true });
        fs.cpSync("tree", process.env.COPY_TO, { recursive: true });
        fs.readFileSync("node_modules/pkg/index.js");
        await import("./lib/mod.mjs");
        execFileSync(process.execPath, ["child.mjs"], { env: { PATH: process.env.PATH } });
        execFileSync("sh", ["scripts/run.sh"]);
        execSync("cat data/f.txt");
        execFileSync("sh", ["-c", "cat data/h.txt"]);
        const { Worker } = await import("node:worker_threads");
        await new Promise((resolve) => new Worker(new URL("./thread.mjs", import.meta.url)).on("exit", resolve));
        const { stdout } = await promisify((await import("node:child_process")).execFile)("sh", ["-c", "echo $AFK_READ_RECORD_FILE"]);
        fs.writeFileSync("seen-file.txt", stdout);
      `,
    });
    const dir = path.join(root, "..", `${path.basename(root)}-records`);
    execFileSync(process.execPath, ["main.mjs"], {
      cwd: root,
      env: { ...process.env, NODE_OPTIONS: `--import=${PRELOAD}`, [RECORD_ENV]: dir, [RECORD_FILE_ENV]: "src/x.test.ts", [RECORD_ROOT_ENV]: root, COPY_TO: path.join(dir, "..", `${path.basename(root)}-copy`) },
    });
    records = recordsIn(dir);
  }, 60_000);

  afterAll(() => {
    for (const p of [root, `${root}-records`, `${root}-copy`]) rmSync(p, { recursive: true, force: true });
  });

  it("records the process's reads, opens to read, stats and checks under the repo, and no write or package, keeping each call's own properties such as realpathSync.native", () => {
    const main = records.find((r) => r.modules.includes("main.mjs"))!;
    expect(main.file).toBe("src/x.test.ts");
    expect(main.reads).toEqual(expect.arrayContaining(["data/a.txt", "data/b.txt", "data/c.txt", "data/d.txt", "data/g.txt", "data/missing"]));
    expect(main.reads).not.toContain("written.txt");
    expect(main.reads.some((p) => p.startsWith("node_modules"))).toBe(false);
  });

  it("records a listing as its directory, and a recursive one or a copied tree as the tree", () => {
    const main = records.find((r) => r.modules.includes("main.mjs"))!;
    expect(main.lists).toEqual(["data/*", "tree/**"]);
  });

  it("records the modules node loads, the process's own script among them", () => {
    const main = records.find((r) => r.modules.includes("main.mjs"))!;
    expect(main.modules).toEqual(expect.arrayContaining(["main.mjs", "lib/mod.mjs"]));
  });

  it("preloads itself into a node child given an env of its own, whose reads and script are the same test file's", () => {
    const child = records.find((r) => r.modules.includes("child.mjs"))!;
    expect(child).toMatchObject({ file: "src/x.test.ts", child: true });
    expect(child.reads).toContain("data/e.txt");
  });

  it("records an untraced child by the repo paths its command line names and the directories its scripts name", () => {
    const main = records.find((r) => r.modules.includes("main.mjs"))!;
    expect(main.untraced).toEqual(
      expect.arrayContaining([
        { command: "sh", cwd: "", paths: ["scripts/run.sh"], scriptDirs: ["deploy", "deploy/hub"] },
        { command: "cat", cwd: "", paths: ["data/f.txt"], scriptDirs: [] },
      ]),
    );
  });

  it("reads a shell's -c line as a command line, so the paths in it are its child's (AFK-11886)", () => {
    const main = records.find((r) => r.modules.includes("main.mjs"))!;
    expect(main.untraced).toContainEqual({ command: "sh", cwd: "", paths: ["data/h.txt"], scriptDirs: [] });
  });

  it("preloads itself into a worker thread started from a file, whose script its test file loads and whose reads are its own (AFK-11886)", () => {
    const main = records.find((r) => r.modules.includes("main.mjs"))!;
    expect(main.modules).toContain("thread.mjs");
    expect(records.find((r) => r.reads.includes("data/i.txt"))).toMatchObject({ file: "src/x.test.ts", child: true, modules: [] });
  });

  it("hands its children the test file, and keeps a promisified execFile's own answer", () => {
    expect(readFileSync(path.join(root, "seen-file.txt"), "utf8").trim()).toBe("src/x.test.ts");
  });
});

describe("the recorder in the test file's own process", () => {
  it("records the modules vitest evaluated, by the worker's module map", () => {
    const root = repo({ "src/a.ts": "", "run.mjs": "" });
    const dir = `${root}-records`;
    try {
      const script = `
        globalThis.__vitest_worker__ = { evaluatedModules: { fileToModulesMap: new Map([[${JSON.stringify(path.join(root, "src/a.ts"))}, []], ["node:fs", []], ["/elsewhere/b.ts", []]]) } };
        const { startRecording } = await import(${JSON.stringify(RECORDER)});
        startRecording({ root: ${JSON.stringify(root)}, dir: ${JSON.stringify(dir)}, file: "src/a.test.ts", child: false })();
      `;
      execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd: root });
      const [record] = recordsIn(dir);
      expect(record).toMatchObject({ file: "src/a.test.ts", child: false, evaluated: ["src/a.ts"] });
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("what the recorder reads of a path and a command line", () => {
  it("takes a path under the root by string, URL or Buffer, and leaves out packages, git, a URL taken for a path and anything outside", () => {
    expect(repoPath("/r", "/r/a/b.txt")).toBe("a/b.txt");
    expect(repoPath("/r", new URL("file:///r/a.txt"))).toBe("a.txt");
    expect(repoPath("/r", Buffer.from("/r/a.txt"))).toBe("a.txt");
    expect(repoPath("/r", "/r")).toBe("");
    expect(repoPath("/r", "/r/node_modules/x/y.js")).toBeNull();
    expect(repoPath("/r", "/r/src/node_modules/x.js")).toBeNull();
    expect(repoPath("/r", "/r/.git/HEAD")).toBeNull();
    expect(repoPath("/r", "/other/a.txt")).toBeNull();
    expect(repoPath("/r", 3)).toBeNull();
    expect(repoPath("/r", "http://127.0.0.1:40247")).toBeNull();
  });

  it("splits a command line into words, quotes off, with each --flag=value's value beside it", () => {
    expect(wordsOf(`helm template "deploy/hub" --values=deploy/x.yaml | grep -q a; cat 'k8s/a'`)).toEqual(["helm", "template", "deploy/hub", "--values=deploy/x.yaml", "deploy/x.yaml", "grep", "-q", "a", "cat", "k8s/a"]);
  });

  it("resolves an untraced child's paths against its own working directory", () => {
    const root = repo({ "deploy/hub/values.yaml": "", "deploy/run.sh": "cat ../k8s/x.yaml\n", "k8s/x.yaml": "" });
    try {
      const call = { command: "sh", args: ["run.sh", "hub/values.yaml", "missing.txt"], options: { cwd: path.join(root, "deploy") }, optionsAt: 2, shell: false };
      expect(untracedOf(root, call)).toEqual({ command: "sh", cwd: "deploy", paths: ["deploy/hub/values.yaml", "deploy/run.sh"], scriptDirs: ["k8s"] });
      expect(untracedOf(root, { ...call, options: { cwd: tmpdir() }, args: ["x"] }).cwd).toBeNull();
      expect(dirsScriptNames(root, "deploy/hub/values.yaml")).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("names no directory for a script's word that is all variables, the directory it is read from or the root by its own path, and keeps a climb (AFK-14727)", () => {
    const root = repo({ "deploy/hub/run.sh": 'cat "$d/$1" "$INST/$VALUES" "$NS/$SECRET." ./ ${OUT}/\ncat "$DIR/../../k8s/x.yaml" "$DIR/../.."\n', "deploy/cell/run.sh": 'cat "$d/$1" ./\n', "k8s/x.yaml": "" });
    try {
      expect(dirsScriptNames(root, "deploy/cell/run.sh")).toEqual([]);
      expect(dirsScriptNames(root, "deploy/hub/run.sh")).toEqual(["", "k8s"]);
      writeFileSync(path.join(root, "deploy/cell/pod.sh"), `cd ${root} && docker run -w ${root}/ x\ncat ${root}/k8s/x.yaml\n`);
      expect(dirsScriptNames(root, "deploy/cell/pod.sh")).toEqual(["k8s"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads a wrapper's shell line as a command line, so the paths in it are its child's (AFK-12980)", () => {
    const root = repo({ "images/shell/sign-in": "#!/bin/sh\n", "deploy/hub/values.yaml": "" });
    try {
      const signIn = path.join(root, "images/shell/sign-in");
      const setsid = { command: "setsid", args: ["-w", "bash", "-c", `${signIn} --tenant t >out 2>err`], options: { cwd: tmpdir() }, optionsAt: 2, shell: false };
      expect(untracedOf(root, setsid)).toEqual({ command: "setsid", cwd: null, paths: ["images/shell/sign-in"], scriptDirs: [] });
      const script = { command: "script", args: ["-qec", `cat ${path.join(root, "deploy/hub/values.yaml")}; ${signIn}`, "/dev/null"], options: { cwd: tmpdir() }, optionsAt: 2, shell: false };
      expect(untracedOf(root, script).paths).toEqual(["deploy/hub/values.yaml", "images/shell/sign-in"]);
      const timeout = { command: "/usr/bin/timeout", args: ["5", "sh", "-c", `${signIn} once`], options: { cwd: tmpdir() }, optionsAt: 2, shell: false };
      expect(untracedOf(root, timeout).paths).toEqual(["images/shell/sign-in"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads a python -c program as a command line, so a directory it puts on sys.path is its child's (AFK-12980)", () => {
    const root = repo({ "deploy/hub/openbao/cells.py": "" });
    try {
      const program = `import sys, json; sys.path.insert(0, ${JSON.stringify(path.join(root, "deploy/hub/openbao"))}); import cells\nprint(json.dumps(cells.x))`;
      expect(untracedOf(root, { command: "python3", args: ["-I", "-c", program], options: { cwd: tmpdir() }, optionsAt: 2, shell: false })).toEqual({ command: "python3", cwd: null, paths: ["deploy/hub/openbao"], scriptDirs: [] });
      expect(untracedOf(root, { command: "python3.12", args: ["-Ic", program], options: { cwd: tmpdir() }, optionsAt: 2, shell: false }).paths).toEqual(["deploy/hub/openbao"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps an argument with a space one word for a program that is neither a shell, a wrapper nor python -c (AFK-12980)", () => {
    const root = repo({ "deploy/hub/values.yaml": "" });
    try {
      const line = `cat ${path.join(root, "deploy/hub/values.yaml")}`;
      for (const [command, args] of [["git", ["commit", "-m", line]], ["python3", ["-I", "run.py", line]], ["sh", ["run.sh", line]]] as const) {
        expect(untracedOf(root, { command, args: [...args], options: { cwd: tmpdir() }, optionsAt: 2, shell: false }).paths).toEqual([]);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads a script a command line names in the temporary directory for the repo directories it names by absolute path, but not a large or binary one (AFK-12980)", () => {
    const root = repo({ "deploy/hub/openbao/cells.py": "" });
    const dir = mkdtempSync(path.join(tmpdir(), "afk-12980-"));
    try {
      const scripts = path.join(root, "deploy/hub/openbao");
      writeFileSync(path.join(dir, "harness.py"), `import sys\nsys.path.insert(0, ${JSON.stringify(scripts)})\nimport cells\n`);
      writeFileSync(path.join(dir, "large.py"), `sys.path.insert(0, ${JSON.stringify(scripts)})\n${"#".repeat(256 * 1024)}\n`);
      writeFileSync(path.join(dir, "binary"), `${scripts}\u0000`);
      // A sandbox's copy of a repo script, whose relative paths name the copy, never the repo.
      writeFileSync(path.join(dir, "copy.sh"), "cat deploy/hub/openbao/cells.py ../openbao/cells.py\n");
      const pty = "import os, pty, sys\nsys.exit(os.waitstatus_to_exitcode(pty.spawn(['sh', '-c', sys.argv[1]])))";
      const under = (file: string) => untracedOf(root, { command: "python3", args: ["-I", "-c", pty, `printf 'k\\n' | python3 -I ${path.join(dir, file)} 8200`], options: { cwd: tmpdir() }, optionsAt: 2, shell: false });
      expect(under("harness.py")).toEqual({ command: "python3", cwd: null, paths: [], scriptDirs: ["deploy/hub/openbao"] });
      expect(under("large.py").scriptDirs).toEqual([]);
      expect(under("binary").scriptDirs).toEqual([]);
      expect(under("gone.py").scriptDirs).toEqual([]);
      expect(under("copy.sh").scriptDirs).toEqual([]);
      // Named as one word to a program that runs no line, the harness isn't read.
      expect(untracedOf(root, { command: "cat", args: [path.join(dir, "harness.py")], options: { cwd: tmpdir() }, optionsAt: 2, shell: false }).scriptDirs).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gives a worker thread only its process's loaders, each with its value, since a thread refuses V8's flags", () => {
    expect(loadersOf(["--no-wasm-code-gc", "--require", "/a.cjs", "--import=/b.mjs", "--conditions", "dev", "--max-old-space-size=100"])).toEqual(["--require", "/a.cjs", "--import=/b.mjs", "--conditions", "dev"]);
  });

  it("keeps a thread writing past a tick that meets its record's directory gone, and throws any other failure (AFK-11886)", async () => {
    const gone = Object.assign(new Error("ENOENT: no such file or directory, open 'x.json'"), { code: "ENOENT" });
    let calls = 0;
    // The race the test setup's cleanup runs into: the first two ticks meet ENOENT, the third writes.
    const written = new Promise<void>((resolve) => {
      const timer = keepWriting(() => {
        calls += 1;
        if (calls <= 2) throw gone;
        clearInterval(timer);
        resolve();
      }, 1);
    });
    await written;
    expect(calls).toBe(3);
    const denied = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    expect(() => writeQuietly(() => { throw denied; })).toThrow(/EACCES/);
  });

  it("reads a record whole while a thread's next write of it is under way (AFK-12946)", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-12946-"));
    const target = recordPath(dir, "src/x.test.ts", 1, 2);
    const record = (reads: string[]): Recorded => ({ file: "src/x.test.ts", pid: 1, child: false, reads, lists: [], modules: [], evaluated: [], untraced: [] });
    const write = fs.writeFileSync;
    const seen: Recorded[][] = [];
    // Each write stops half way while the map check reads the directory, as a thread's tick can be cut by the check.
    const spy = vi.spyOn(fs, "writeFileSync").mockImplementation((p, text) => {
      write(p, String(text).slice(0, String(text).length / 2));
      seen.push(recordsIn(dir));
      write(p, text);
    });
    try {
      writeRecord(target, record(["a.ts"]));
      writeRecord(target, record(["a.ts", "b.ts"]));
    } finally {
      spy.mockRestore();
    }
    expect(seen).toEqual([[], [record(["a.ts"])]]);
    expect(recordsIn(dir)).toEqual([record(["a.ts", "b.ts"])]);
    expect(readdirSync(dir)).toEqual([path.basename(target)]);
    rmSync(dir, { recursive: true, force: true });
  });

  it("records no esbuild that esbuild's own API starts for tsx at the root, so the map check passes with no root held (AFK-14864)", () => {
    const tsx = createRequire(import.meta.url).resolve("tsx");
    const esbuild = path.dirname(createRequire(tsx).resolve("esbuild/package.json"));
    const binary = createRequire(path.join(esbuild, "package.json")).resolve(`@esbuild/${process.platform}-${process.arch}/bin/esbuild`);
    // The script's source is the run's own, so tsx's cache never spares it esbuild, and it waits for esbuild's
    // sync worker thread, the thread that starts the service, to write its record before it ends.
    const root = repo({
      "job.ts": `import { existsSync, readdirSync } from "node:fs";\nconst run: string = ${JSON.stringify(`${process.pid}-${Date.now()}`)};\nconst until = Date.now() + 20_000;\nconst written = () => existsSync(process.env.AFK_READ_RECORD!) && readdirSync(process.env.AFK_READ_RECORD!).some((f) => f.includes(\`-\${process.pid}-\`) && !f.endsWith("-0.json") && f.endsWith(".json"));\nwhile (!written() && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);\nconsole.log(run);\n`,
    });
    const bin = mkdtempSync(path.join(tmpdir(), "afk-14864-bin-"));
    const dir = path.join(root, "..", `${path.basename(root)}-records`);
    const mark = path.join(bin, "started");
    writeFileSync(path.join(bin, "esbuild"), `#!/bin/sh\necho "$@" >> "${mark}"\nexec "${binary}" "$@"\n`, { mode: 0o755 });
    try {
      execFileSync(process.execPath, ["--import", tsx, "job.ts"], {
        cwd: root,
        env: { ...process.env, NODE_OPTIONS: `--import=${PRELOAD}`, [RECORD_ENV]: dir, [RECORD_FILE_ENV]: "src/x.test.ts", [RECORD_ROOT_ENV]: root, ESBUILD_BINARY_PATH: path.join(bin, "esbuild"), TSX_DISABLE_CACHE: "1" },
      });
      const records = recordsIn(dir);
      const map = { reads: { "job.ts": ["src/x.test.ts"], "package.json": ["src/x.test.ts"], "tsconfig.json": ["src/x.test.ts"] }, untraced: {} };
      expect({
        started: /^--service=\S+/.test(readFileSync(mark, "utf8")),
        loaded: records.some((r) => r.modules.includes("job.ts")),
        untraced: records.flatMap((r) => r.untraced),
        breaches: breachesOf(records, "src/x.test.ts", { map, fallback: { paths: [], setup: [] } }),
      }).toEqual({ started: true, loaded: true, untraced: [], breaches: [] });
    } finally {
      for (const p of [root, dir, bin]) rmSync(p, { recursive: true, force: true });
    }
  }, 60_000);

  it("still records an esbuild started outside esbuild's own API, with other arguments, or where the stack is cut (AFK-14864)", () => {
    const call = { command: "/x/node_modules/@esbuild/linux-x64/bin/esbuild", args: ["--service=0.28.2", "--ping"], options: undefined, optionsAt: 2, shell: false };
    const api = "Error\n    at Object.spawn (file:///r/src/lib/read-recorder-children.mts:1:1)\n    at ensureServiceIsRunning (/r/node_modules/.pnpm/esbuild@0.28.2/node_modules/esbuild/lib/main.js:2272:29)";
    const cases: [string, Parameters<typeof isEsbuildService>[0], string | undefined][] = [
      ["the service, kept up", call, api],
      ["the service, run once", { ...call, args: ["--service=0.28.2"] }, api],
      ["no frame of esbuild's API", call, "Error\n    at file:///r/scripts/build.mts:1:1"],
      ["a cut stack", call, undefined],
      ["an empty stack", call, ""],
      ["a build", { ...call, args: ["src/a.ts", "--bundle"] }, api],
      ["a path after the service's arguments", { ...call, args: ["--service=0.28.2", "--ping", "src/a.ts"] }, api],
      ["--ping twice", { ...call, args: ["--service=0.28.2", "--ping", "--ping"] }, api],
      ["another program", { ...call, command: "/usr/bin/sh", args: ["--service=0.28.2"] }, api],
      ["a shell's line", { ...call, command: "sh", args: ["esbuild --service=0.28.2"], shell: true }, api],
      ["esbuild through a shell", { ...call, command: "esbuild", args: ["--service=0;cat"], shell: true }, api],
    ];
    expect(Object.fromEntries(cases.map(([name, c, stack]) => [name, isEsbuildService(c, () => stack)]))).toEqual({
      "the service, kept up": true,
      "the service, run once": true,
      "no frame of esbuild's API": false,
      "a cut stack": false,
      "an empty stack": false,
      "a build": false,
      "a path after the service's arguments": false,
      "--ping twice": false,
      "another program": false,
      "a shell's line": false,
      "esbuild through a shell": false,
    });
  });

  it("adds the preload to NODE_OPTIONS once", () => {
    expect(withPreload(undefined, "/p.mts")).toBe("--import=/p.mts");
    expect(withPreload("--max-old-space-size=100", "/p.mts")).toBe("--max-old-space-size=100 --import=/p.mts");
    expect(withPreload("--import=/p.mts", "/p.mts")).toBe("--import=/p.mts");
  });
});
