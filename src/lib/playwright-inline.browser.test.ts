import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { stillsBrowsers } from "./design-render";
import { inEveryPage, MASK_OFF, MASK_ON, peekAt } from "./playwright-inline";

/**
 * AFK-10222: the page scripts the redacting proxy and afk's stills run, in a
 * real headless Chrome over its debugging port: every password field's value
 * read, a same-origin frame's included, and the mask laid and taken off.
 * Skipped where no browser is installed, as in the lander's container.
 */

const browser = stillsBrowsers().find((p) => !p.includes("Google Chrome.app"));

const PAGE = `data:text/html,${encodeURIComponent(
  `<title>Sign in</title><input id=u value=fixture-admin><input id=p type=password value=hunter2-horse><input id=o autocomplete=one-time-code value=123456><iframe srcdoc="<input type=password value=frame-secret>"></iframe>`,
)}`;

describe.skipIf(!browser)("the redacting proxy's page scripts, in a real browser (AFK-10222)", () => {
  let chrome: ChildProcess;
  let profile: string;
  let port: number;

  beforeAll(async () => {
    profile = mkdtempSync(path.join(os.tmpdir(), "afk-pw-redact-"));
    chrome = spawn(browser!, ["--headless", "--no-sandbox", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", PAGE], { stdio: "ignore" });
    const active = path.join(profile, "DevToolsActivePort");
    for (let i = 0; i < 100 && !existsSync(active); i++) await new Promise((r) => setTimeout(r, 100));
    if (!existsSync(active)) throw new Error(`Chrome wrote no ${active} in 10 s`);
    port = Number(readFileSync(active, "utf8").split("\n")[0]);
    for (let i = 0; i < 100; i++) {
      const titles: unknown[] = await inEveryPage(port, "document.readyState === 'complete' && document.querySelector('iframe')?.contentDocument?.readyState === 'complete'").catch(() => []);
      if (titles.includes(true)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
  }, 20_000);

  afterAll(() => {
    chrome?.kill("SIGKILL");
    if (profile) rmSync(profile, { recursive: true, force: true });
  });

  it("reads every password field's value, a frame's and a one-time code's included, and no other field's", async () => {
    expect((await peekAt(port).passwordValues()).sort()).toEqual(["123456", "frame-secret", "hunter2-horse"]);
    expect(await peekAt(null).passwordValues()).toEqual([]);
  });

  it("lays the mask over every password field, frames included, and takes it off again", async () => {
    const color = "[document, document.querySelector('iframe').contentDocument].map((d) => getComputedStyle(d.querySelector('input[type=password]')).color)";
    const before = (await inEveryPage(port, color)).find(Array.isArray) as string[];
    await inEveryPage(port, MASK_ON);
    const masked = (await inEveryPage(port, color)).find(Array.isArray) as string[];
    expect(masked).toEqual(["rgba(0, 0, 0, 0)", "rgba(0, 0, 0, 0)"]);
    expect((await inEveryPage(port, "getComputedStyle(document.getElementById('u')).color")).find((v) => typeof v === "string")).not.toBe("rgba(0, 0, 0, 0)");
    await inEveryPage(port, MASK_OFF);
    expect((await inEveryPage(port, color)).find(Array.isArray)).toEqual(before);
  });
});
