import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * One Playwright in three places (AFK-5158): the `@playwright/test` package.json
 * pins, the image the `e2e` and `browser` checks run in (.afk/checks.yaml, the
 * same reference written in each, AFK-14407), and the browser afk's toolchain
 * installs for a Do's pod (.devcontainer/Dockerfile). Each Playwright launches
 * only its own browser build, so a landing that moves one without the others
 * fails here.
 */

const ROOT = path.resolve(__dirname, "../..");
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

const pinned = JSON.parse(read("package.json")) as { devDependencies?: Record<string, string>; dependencies?: Record<string, string> };
const packageVersion = pinned.devDependencies?.["@playwright/test"] ?? pinned.dependencies?.["@playwright/test"];
const checkImage = /^ {2}e2e:\n {4}image: mcr\.microsoft\.com\/playwright:v([^-@\s]+)-/m.exec(read(".afk/checks.yaml"))?.[1];
/** The whole image reference a check's entry names first, as `image: <ref>` on the line after its name. */
const imageOf = (check: string) => new RegExp(`^ {2}${check}:\\n {4}image: (\\S+)$`, "m").exec(read(".afk/checks.yaml"))?.[1];
const toolchainArg = /^ARG PLAYWRIGHT_VERSION=(\S+)$/m.exec(read(".devcontainer/Dockerfile"))?.[1];

describe("Playwright's version", () => {
  it("is pinned exactly in package.json", () => {
    expect(packageVersion).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("is the e2e check's image tag", () => {
    expect(checkImage).toBe(packageVersion);
  });

  it("is the browser check's image, by the same tag and digest as e2e's (AFK-14407)", () => {
    expect(imageOf("e2e")).toMatch(/^mcr\.microsoft\.com\/playwright:v[^@\s]+@sha256:[0-9a-f]{64}$/);
    expect(imageOf("browser")).toBe(imageOf("e2e"));
  });

  it("is the toolchain's PLAYWRIGHT_VERSION", () => {
    expect(toolchainArg).toBe(packageVersion);
  });
});
