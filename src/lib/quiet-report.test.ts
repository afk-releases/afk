import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { quietReports, reports } from "./quiet-report";

describe("quietReports (AFK-7200)", () => {
  it("leaves the network out of every report this Node writes, and still names the C library", () => {
    const was = reports().excludeNetwork;
    try {
      reports().excludeNetwork = false;
      // The Node running this reads the network by default, so the check below means something.
      expect(process.report.getReport()).toHaveProperty("header.networkInterfaces");
      quietReports();
      const report = process.report.getReport() as { header: Record<string, unknown> };
      expect(report.header).not.toHaveProperty("networkInterfaces");
      // The SDK tells musl from glibc by this field, so it must survive.
      if (process.platform === "linux") expect(report.header).toHaveProperty("glibcVersionRuntime");
    } finally {
      reports().excludeNetwork = was;
    }
  });

  it("is what register() does in the nodejs runtime before anything that asks for a report", () => {
    const boot = readFileSync(join(__dirname, "..", "instrumentation.ts"), "utf8");
    const body = boot.slice(boot.indexOf("export async function register()"));
    const lines = body.split("\n").slice(1).map((l) => l.trim()).filter((l) => l && !l.startsWith("//"));
    expect(lines[0]).toBe('if (process.env.NEXT_RUNTIME !== "nodejs") return;');
    // Only the exec relay's install comes first (AFK-7713), and it asks for no report.
    expect(lines[1]).toBe("relayExecFile();");
    expect(lines[2]).toBe("quietReports();");
    expect(boot).toContain('import { quietReports } from "@/lib/quiet-report";');
  });
});
