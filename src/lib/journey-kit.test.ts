import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { COMPOSE_FILES, HTTP_KIT_FILES, KIT_FILES, recorderFiles, recorderStamp, SIM_KIT_FILES } from "./journey-kit";
import type { RecordKinds } from "./journeys-spec";

const kinds = (k: Partial<RecordKinds>): RecordKinds => ({ browser: false, simulator: false, terminal: false, http: false, ...k });
const BROWSER = kinds({ browser: true });
const SIMULATOR = kinds({ simulator: true });
const kit = (fs: string[]) => fs.map((f) => `plugin/afk/driving/${f}`);

describe("the recorder's stamp (AFK-3738)", () => {
  let root: string | null = null;
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
    root = null;
  });
  /** A tree holding every file any kind's recording uses, each with its own name as its text. */
  async function tree(): Promise<string> {
    root = await mkdtemp(path.join(tmpdir(), "afk-recorder-"));
    const all = new Set([BROWSER, SIMULATOR, kinds({ http: true }), kinds({ terminal: true })].flatMap((k) => recorderFiles(k).files));
    for (const f of all) {
      await mkdir(path.dirname(path.join(root, f)), { recursive: true });
      await writeFile(path.join(root, f), f);
    }
    return root;
  }

  it("hashes only the files each kind of surface's recording uses", () => {
    const browser = recorderFiles(BROWSER);
    expect(browser.files).toEqual(expect.arrayContaining([...kit(KIT_FILES), "src/lib/clip-core.ts", "src/lib/journey-blob.ts", "src/lib/record-compose.ts"]));
    expect(browser.files).not.toEqual(expect.arrayContaining(kit(SIM_KIT_FILES).slice(0, 1)));
    expect(browser.flags).toBe(true);
    // A simulator's job composes its own clip (AFK-3651), so its composer's files are its too.
    expect(recorderFiles(SIMULATOR).files).toEqual([...new Set([...browser.files, ...kit(SIM_KIT_FILES), ...COMPOSE_FILES.map((f) => `src/lib/${f}`)])].sort());
    expect(recorderFiles(kinds({ http: true }))).toEqual({ files: [...kit(HTTP_KIT_FILES), "src/lib/http-record.ts", "src/lib/http-exchanges.ts"].sort(), flags: true });
    expect(recorderFiles(kinds({ terminal: true }))).toEqual({ files: ["src/lib/terminal-cast.ts"], flags: false });
    // A journey on two surfaces takes both kinds' files.
    expect(recorderFiles(kinds({ browser: true, http: true })).files).toEqual([...new Set([...browser.files, ...kit(HTTP_KIT_FILES), "src/lib/http-record.ts", "src/lib/http-exchanges.ts"])].sort());
  });

  it("is the same for the same files, and moves only for the kinds whose files changed", async () => {
    const at = await tree();
    const before = { browser: await recorderStamp(BROWSER, at), simulator: await recorderStamp(SIMULATOR, at) };
    expect(before.browser).toMatch(/^[0-9a-f]{16}$/);
    expect(await recorderStamp(BROWSER, at)).toBe(before.browser);
    expect(before.simulator).not.toBe(before.browser);
    // The simulator's recorder changes: a browser journey's stamp holds.
    await writeFile(path.join(at, "plugin/afk/driving/simtaps.mjs"), "changed");
    expect(await recorderStamp(BROWSER, at)).toBe(before.browser);
    expect(await recorderStamp(SIMULATOR, at)).not.toBe(before.simulator);
    // The composer changes: both move.
    const sim = await recorderStamp(SIMULATOR, at);
    await writeFile(path.join(at, "src/lib/journey-blob.ts"), "changed");
    expect(await recorderStamp(BROWSER, at)).not.toBe(before.browser);
    expect(await recorderStamp(SIMULATOR, at)).not.toBe(sim);
  });

  it("hashes a file the tree lacks as missing, the same each time", async () => {
    const at = await tree();
    const whole = await recorderStamp(BROWSER, at);
    await rm(path.join(at, "src/lib/clip-core.ts"));
    const lacking = await recorderStamp(BROWSER, at);
    expect(lacking).not.toBe(whole);
    expect(await recorderStamp(BROWSER, at)).toBe(lacking);
  });

  it("reads every source it hashes from a file the server's build ships", async () => {
    const config = await readFile(path.join(process.cwd(), "next.config.ts"), "utf8");
    const sources = new Set([BROWSER, SIMULATOR, kinds({ http: true }), kinds({ terminal: true })].flatMap((k) => recorderFiles(k).files).filter((f) => f.startsWith("src/")));
    for (const f of sources) expect(config).toContain(`"./${f}"`);
    // The install's own tree has them all, so its stamp is never one of a missing file.
    for (const f of sources) await expect(readFile(path.join(process.cwd(), f))).resolves.toBeTruthy();
  });
});

describe("a recording's compose files (AFK-3651)", () => {
  it("are carried beside a server's build, which reads them from src/lib to hand a Mac job", async () => {
    const config = await readFile(path.join(process.cwd(), "next.config.ts"), "utf8");
    for (const f of COMPOSE_FILES) expect(config).toContain(`"./src/lib/${f}"`);
  });
});
