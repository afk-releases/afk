import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * afk's starter texts (AFK-3326): the wording a product's tech lead adapts
 * into a section of its Verification standard. afk owns and versions them.
 * A later version that adds or tightens a requirement is signed by the user
 * on a card before it lands; one that only reshapes the text, or makes it
 * say what a gate already counts, is the tech lead's to land, its commit
 * saying so (AFK-13476, on the user's call). Each names no product.
 *
 * A text's version is its heading line's, `**Test shape** (starter version 2)`,
 * so the file is the one decider of both, and a version is the commit that
 * set it. The retrofit wave (`starter-wave.ts`, AFK-3338) brings each version
 * to products: it reads the version a product adopted from its section
 * (`adoptedVersion`) and wakes its tech lead where afk's is newer.
 *
 * Each rule is a `### N.` heading opening with a one-sentence `>` statement
 * (AFK-12739), as afk's own standard writes its rules, so a Verify on a
 * product that adopted a text is quoted its rules' statements rather than
 * the section whole (`policyShape`).
 *
 * Read from `process.cwd()`, as the store's migrations are: the standalone
 * build carries the directory by an `outputFileTracingIncludes` glob
 * (`next.config.ts`), and the read says `turbopackIgnore`.
 */
export const STARTER_TEXTS_DIR = path.join(/*turbopackIgnore: true*/ process.cwd(), "src", "lib", "starter-texts");

export interface StarterText {
  version: number;
  /** The whole text, its heading line included, as a section adapts it. */
  text: string;
}

const VERSION_LINE = /^\*\*(.+?)\*\* \(starter version (\d+)\)$/;

/** One starter text, by its heading's title: its text and the version its heading line gives. */
export function readStarterText(file: string, title: string, dir = STARTER_TEXTS_DIR): StarterText {
  const where = path.join(/*turbopackIgnore: true*/ dir, file);
  const text = readFileSync(/*turbopackIgnore: true*/ where, "utf8");
  const first = text.slice(0, text.indexOf("\n"));
  const line = VERSION_LINE.exec(first);
  if (!line || line[1] !== title) {
    throw new Error(`${where} opens with no version line: want "**${title}** (starter version <n>)", got "${first}"`);
  }
  return { version: Number(line[2]), text };
}

/** The Test shape section's starter text (the test-shape plan's P1). */
export function testShapeStarter(dir = STARTER_TEXTS_DIR): StarterText {
  return readStarterText("test-shape.md", "Test shape", dir);
}

/** The Dependency direction section's starter text (AFK-5132's plan, S1). */
export function dependencyDirectionStarter(dir = STARTER_TEXTS_DIR): StarterText {
  return readStarterText("dependency-direction.md", "Dependency direction", dir);
}

/**
 * The Code health section's starter text (the code-health plan's R1,
 * AFK-10363), which the wave brings to every product (R8, AFK-10370). Its
 * Limits table is held to `code-health-limits.ts`, the limits' one decider.
 */
export function codeHealthStarter(dir = STARTER_TEXTS_DIR): StarterText {
  return readStarterText("code-health.md", "Code health", dir);
}

/** What each Code health version after the first changed, which its place in `STARTERS` carries (AFK-10370). */
export const CODE_HEALTH_CHANGES: Readonly<Record<number, string>> = {
  2: "gives each rule a `###` heading numbered as before, opening with a one-sentence `>` statement of what it requires, and keeps every rule's words beneath where they are more than that sentence, and moves the Files paragraph above rule 1. No rule is added, dropped or changed.",
  3: "rule 5 says how a commit body names an exception, as the platform's reading counts it: a function in one paragraph or list item by the path of its file, its own name and the name of each limit it is past; a file by its path and each limit's name; a duplicated block by a path in its group and \"duplicated lines\"; a limit by its name in the Limits table's Smell column. A function with no name is never explained. Every other word and every limit is kept.",
};

/**
 * Every starter text the retrofit wave brings (AFK-3338), with a line on
 * what each version after the first changed, which a raised version's wake
 * says. `starter-texts.test.ts` holds every version past 1 to a line.
 */
export interface Starter {
  /** The heading's title, which is also the section's heading in a product's Verification standard. */
  title: string;
  read: (dir?: string) => StarterText;
  /** What each version changed from the one before, by version. */
  changes: Readonly<Record<number, string>>;
  /**
   * Whether the wave waits for the product's accepted views marking its
   * edges before it brings this text, as Test shape's links them. Code
   * health's needs none, so it waits only for the tech lead and a standard.
   */
  needsViews: boolean;
}

export const STARTERS: readonly Starter[] = [
  {
    title: "Test shape",
    read: testShapeStarter,
    changes: {
      2: "adds a Measures paragraph naming the two measures the rules serve, and a ninth rule: when a measure misses its target, the tech lead decides for each test file that dominates it. Rules 1 to 8 are unchanged.",
      3: "rule 4 adds making a file's edge cheaper to reach while it stays real, where the file's time goes to reaching the edge rather than to its fixtures, and has a cheaper way that starts processes of its own name in its proof what they add to the check's memory peak. Rule 9 decides each file's fix from a split of its time by cause, adds the cheaper edge among the fixes, and has a todo filed for a file ask for that split first. The other rules are unchanged.",
      4: "gives each rule a `###` heading numbered as before, opening with a one-sentence `>` statement of what it requires, and keeps every rule's words beneath where they are more than that sentence, and moves the Files paragraph above rule 1. No rule is added, dropped or changed.",
      5: "changes two things. Rule 7 is now held by a check on every landing, which fails a new test past the product's bound and a change that makes a listed file dearer or adds to its asserted calls, unless the change says why. The Measures paragraph reads the suite's cost a test from its files' summed time, never its wall time. The other rules are unchanged.",
    },
    needsViews: true,
  },
  {
    title: "Dependency direction",
    read: dependencyDirectionStarter,
    changes: {
      2: "gives each rule a `###` heading numbered as before, opening with a one-sentence `>` statement of what it requires, and keeps every rule's words beneath where they are more than that sentence. No rule is added, dropped or changed.",
    },
    needsViews: true,
  },
  { title: "Code health", read: codeHealthStarter, changes: CODE_HEALTH_CHANGES, needsViews: false },
];

const HEADING = /^(#{1,6})[ \t]+(.+?)[ \t#]*$/;

/**
 * The starter version a product's Verification standard adopted for a
 * section: the highest "starter version N" written in the section headed
 * `title`, down to the next heading at its level or above. Null where the
 * standard has no such section, or the section names no version.
 */
export function adoptedVersion(standard: string, title: string): number | null {
  const lines = standard.split("\n");
  const want = title.toLowerCase();
  let level = 0;
  let found: number | null = null;
  for (const line of lines) {
    const h = HEADING.exec(line);
    if (h && level && h[1].length <= level) break;
    if (h && !level) {
      const text = h[2].toLowerCase();
      if (text.startsWith(want) && !/[a-z]/.test(text.charAt(want.length))) level = h[1].length;
    }
    if (!level) continue;
    for (const m of line.matchAll(/starter version (\d+)/gi)) found = Math.max(found ?? 0, Number(m[1]));
  }
  return found;
}
