import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseChecks } from "../checks";

/**
 * The devcontainers CLI's own reading of an image reference, as 0.90.0's
 * bundle has it (`dist/spec-node/devContainersSpecCLI.js`): it reads a base
 * image's details before applying a feature, and returns nothing for a
 * reference it can't parse. Everything before the last `@` is the resource,
 * and a tag at its end is cut off and checked as the tag, so a tag and a
 * digest together parse (AFK-5048); 0.89.0 left the tag in the path, which
 * failed the path's rule. A bump of the builder's pin is where this copy is
 * read again.
 */
const CLI_VERSION = "0.90.0";
const PATH_RULE = /^[a-z0-9]+([._-][a-z0-9]+)*(\/[a-z0-9]+([._-][a-z0-9]+)*)*$/;
const TAG_RULE = /^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127}$/;

function cliParses(reference: string): boolean {
  const input = reference.toLowerCase();
  if (input.startsWith(".")) return false;
  const at = input.lastIndexOf("@");
  const colon = input.lastIndexOf(":");
  let resource: string;
  let tag: string | undefined;
  if (at !== -1) {
    resource = input.substring(0, at);
    const tagAt = resource.lastIndexOf(":");
    if (tagAt > resource.lastIndexOf("/")) {
      tag = resource.substring(tagAt + 1);
      resource = resource.substring(0, tagAt);
    }
    const digest = input.substring(at + 1).split(":");
    if (digest.length !== 2 || digest[0] !== "sha256") return false;
  } else if (colon !== -1 && colon > input.lastIndexOf("/")) {
    resource = input.substring(0, colon);
    tag = input.substring(colon + 1);
  } else {
    resource = input;
    tag = "latest";
  }
  if (tag && !TAG_RULE.test(tag)) return false;
  const parts = resource.split("/");
  return PATH_RULE.test(`${parts.slice(1, -1).join("/")}/${parts[parts.length - 1]}`);
}

/** The CLI fetches a short reference from Docker Hub, so it qualifies it first. */
function qualified(reference: string): string {
  const parts = reference.split("/");
  if (parts.length === 1) return `docker.io/library/${reference}`;
  if (parts.length === 2) return reference.startsWith("docker.io/") ? `docker.io/library/${parts[1]}` : `docker.io/${reference}`;
  return reference;
}

const dockerfile = readFileSync(".devcontainer/Dockerfile", "utf8");
const base = /^FROM\s+(?:--platform=\S+\s+)?(\S+)/m.exec(dockerfile)?.[1] ?? "";

describe("afk's toolchain base (AFK-4649)", () => {
  it("is read with the CLI the cell's toolchain builder pins", () => {
    const pin = /^ARG DEVCONTAINERS_CLI_VERSION=(\S+)$/m.exec(readFileSync("images/builder/Dockerfile", "utf8"))?.[1];
    expect(pin, "the builder's CLI moved: read its image-name parser again and update this copy").toBe(CLI_VERSION);
  });

  it("takes a tag and a digest together, as 75d4877's base had them, and either alone", () => {
    const digest = "sha256:2015e2c863cb1e608bc0876860dd063cdb9e3d9a02dca63d1c2fce8fad02d088";
    expect(cliParses(`mcr.microsoft.com/devcontainers/javascript-node:5.2.5-24-trixie@${digest}`)).toBe(true);
    expect(cliParses(`mcr.microsoft.com/devcontainers/javascript-node:5.2.5 24@${digest}`)).toBe(false);
    expect(cliParses(`mcr.microsoft.com/devcontainers/javascript-node@${digest}`)).toBe(true);
    expect(cliParses("mcr.microsoft.com/devcontainers/javascript-node:24-bookworm")).toBe(true);
    expect(cliParses(qualified("debian:trixie-slim"))).toBe(true);
  });

  it("is a reference the CLI parses, pinned by digest to the image afk's checks run on", () => {
    expect(base).not.toBe("");
    expect(cliParses(qualified(base)), `the devcontainers CLI ${CLI_VERSION} can't parse ${base}`).toBe(true);
    const digestOf = (reference: string) => /@(sha256:[0-9a-f]{64})$/.exec(reference)?.[1];
    const checksImage = parseChecks(readFileSync(".afk/checks.yaml", "utf8")).image ?? "";
    expect(digestOf(base)).toBeDefined();
    expect(digestOf(base)).toBe(digestOf(checksImage));
    expect(base.split("@")[0]).toBe(checksImage.split("@")[0].replace(/:[^/:]+$/, ""));
  });
});
