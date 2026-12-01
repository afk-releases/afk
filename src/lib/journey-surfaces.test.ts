import { describe, expect, it } from "vitest";
import { ptyScript, recordEnvOf, recordScript, tracedScript } from "./journey-surfaces";
import { recordKinds, unrecordable } from "./journeys-spec";

describe("what a journey records (AFK-1865)", () => {
  it("reads its kinds from its surfaces, and refuses a terminal beside a browser or a simulator, and a simulator beside http (AFK-3783)", () => {
    const k = (...kinds: string[]) => recordKinds({ surfaces: kinds.map((kind) => ({ kind: kind as "browser", name: kind })) });
    expect(unrecordable(k("terminal", "http"))).toBeNull();
    expect(unrecordable(k("browser", "http"))).toBeNull();
    expect(unrecordable(k("browser", "terminal"))).toMatch(/doesn't record those into one recording yet/);
    expect(unrecordable(k("browser", "simulator"))).toBeNull();
    expect(unrecordable(k("simulator", "http"))).toBe("it runs on a simulator beside an http surface, and afk doesn't record those together yet");
  });

  it("traces a terminal's command behind afk's marker, with bash's depth where it has bash", () => {
    expect(tracedScript("echo hi", "bash")).toBe("PS4=$'\\e]697;afk-cmd;${BASH_SUBSHELL};${FUNCNAME[0]:-};$$;$BASHPID\\a'\nset -x\necho hi");
    expect(tracedScript("echo hi", "sh")).toContain("set -x\necho hi");
  });

  it("starts the proxy first, through any proxy the run was given, and points the run at it", () => {
    const script = recordScript({ terminal: false, http: true }, "/afk-record");
    expect(script).toContain('AFK_UPSTREAM_PROXY="$afk_up" AFK_UPSTREAM_NO_PROXY="$afk_direct" node /afk-kit/http-rec.cjs /afk-record/http.jsonl &');
    expect(script).toContain("export HTTP_PROXY=http://127.0.0.1:47100 http_proxy=http://127.0.0.1:47100 HTTPS_PROXY=http://127.0.0.1:47100 https_proxy=http://127.0.0.1:47100 NO_PROXY= no_proxy= NODE_USE_ENV_PROXY=1");
    expect(script.trim().split("\n").at(-1)).toBe('sh -c "$AFK_RUN"');
    const env = recordEnvOf({ terminal: false, http: true }, "npx playwright test");
    // The proxy variables are set by the script, after the run's own are handed to the proxy, never by the env.
    expect(env).toEqual({ AFK_RUN: "npx playwright test", AFK_WEBHOOKS: "http://127.0.0.1:47101" });
  });

  it("runs a cell's terminal under busybox's script, ending as the run did (AFK-3699)", () => {
    expect(ptyScript("/afk-record")).toBe(
      `SHELL=/bin/sh /afk-pty/busybox script -q -t/afk-record/terminal.timing -c 'sh -c "$AFK_RECORD"; echo $? > /afk-record/terminal.code' /afk-record/terminal.out\nexit "$(cat /afk-record/terminal.code 2>/dev/null || echo 1)"`,
    );
  });

  it("runs a terminal journey's command traced, in bash where the image has it", () => {
    const script = recordScript({ terminal: true, http: false }, "/afk-record");
    expect(script).not.toContain("http-rec");
    expect(script).toContain('bash -c "$AFK_RUN_BASH"; else sh -c "$AFK_RUN_SH"');
    expect(recordEnvOf({ terminal: true, http: false }, "./cli init").AFK_RUN_BASH).toMatch(/set -x\n\.\/cli init$/);
  });
});
