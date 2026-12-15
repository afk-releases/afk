import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { OPENBAO_AWS_IMAGES, OPENBAO_AZURE_IMAGES, OPENBAO_IMAGES, openbaoImages } from "./openbao-images";

const DIR = path.join(process.cwd(), "deploy/hub/openbao");
const read = (file: string) => readFileSync(path.join(DIR, file), "utf8");

/**
 * Where deploy/hub/install.sh uses each file under deploy/hub/openbao/ that
 * can name an image: on Azure, on EKS, or on both (restore.py, run by hand on
 * either). A file added there fails the first case until it is placed here.
 */
const FILES: Record<string, "azure" | "aws" | "both"> = {
  "values.yaml": "azure",
  "snapshot.yaml": "azure",
  "restore-check.yaml": "azure",
  "values-aws.yaml": "aws",
  "snapshot-aws.yaml": "aws",
  "board.py": "both",
  "cells.py": "both",
  "init.py": "both",
  "move.py": "both",
  "rekey.py": "both",
  "restore-check.py": "both",
  "restore.py": "both",
  "restore_check_job.py": "both",
  "snapshot.py": "both",
};

/** A reference by digest, in any form the files write it: `image:` keys, the plugin's HCL `image = "…"`, restore.py's `FETCH_IMAGE = "…"`. */
const BY_DIGEST = /[a-z0-9][\w./-]*(?::[\w.-]+)?@sha256:[0-9a-f]{64}/g;

/** The server a values file pins: quay.io/openbao/openbao, the chart's own repository, at `server.image.tag`. */
function server(file: string): string {
  const values = parse(read(file)) as { server: { image: { repository?: string; tag: string } } };
  // The chart's default repository, which the values leave alone.
  expect(values.server.image.repository).toBeUndefined();
  return `quay.io/openbao/openbao:${values.server.image.tag}`;
}

/** Every image a file pins: a values file's server, and every other reference by digest. */
function pinned(file: string): string[] {
  const text = read(file);
  if (!file.startsWith("values")) return text.match(BY_DIGEST) ?? [];
  return [server(file), ...(text.replace(/^\s+tag:\s*"[^"]*"\s*$/m, "").match(BY_DIGEST) ?? [])];
}

describe("OpenBao's images (AFK-14159)", () => {
  it("knows every file under deploy/hub/openbao/ that can name an image", () => {
    const files = readdirSync(DIR).filter((f) => /\.(ya?ml|py)$/.test(f)).sort();
    expect(files).toEqual(Object.keys(FILES).sort());
  });

  it("lists, for each cloud, exactly the images its files pin", () => {
    for (const cloud of ["azure", "aws"] as const) {
      const files = Object.entries(FILES).filter(([, c]) => c === cloud || c === "both").map(([f]) => f);
      const refs = [...new Set(files.flatMap(pinned))].sort();
      expect(refs).toEqual([...openbaoImages(cloud)].sort());
    }
    // Each cloud's list holds its own values file's server, so the two must agree for OPENBAO_IMAGES to hold both.
    expect(server("values.yaml")).toBe(server("values-aws.yaml"));
    expect(OPENBAO_IMAGES[0]).toMatch(/^quay\.io\/openbao\/openbao:[\w.]+@sha256:[0-9a-f]{64}$/);
  });

  it("names every image by digest, but the restore check's, which install.sh fills with the server's own", () => {
    for (const file of Object.keys(FILES)) {
      for (const m of read(file).matchAll(/\bimage[ \t]*[:=][ \t]*"?([^"\s,}]+)/g)) {
        if (m[1] === "__IMAGE__" || m[1].startsWith("c[")) continue;
        expect(m[1], `${file}: ${m[0]}`).toMatch(/@sha256:[0-9a-f]{64}$/);
      }
      for (const m of read(file).matchAll(/_IMAGE\s*=\s*"([^"]*)"/g)) expect(m[1], file).toMatch(/@sha256:[0-9a-f]{64}$/);
    }
    // install.sh fills __IMAGE__ from the server's render, so it adds no image of its own.
    expect(readFileSync(path.join(process.cwd(), "deploy/hub/install.sh"), "utf8")).toMatch(/OPENBAO_IMAGE=\$\(awk '[^']*image: [^']*' <<<"\$OPENBAO_SERVER"\)/);
  });

  it("runs only the server from the chart: its injector, CSI provider and UI are off", () => {
    for (const file of ["values.yaml", "values-aws.yaml"]) {
      const values = parse(read(file)) as Record<string, { enabled?: boolean }>;
      expect([values.injector?.enabled, values.csi?.enabled, values.ui?.enabled], file).toEqual([false, false, false]);
    }
  });

  it("scans the seal's plugin for the hub's own cloud alone", () => {
    expect(openbaoImages("aws")).toEqual([...OPENBAO_IMAGES, ...OPENBAO_AWS_IMAGES]);
    for (const cloud of ["azure", undefined]) expect(openbaoImages(cloud)).toEqual([...OPENBAO_IMAGES, ...OPENBAO_AZURE_IMAGES]);
  });
});
