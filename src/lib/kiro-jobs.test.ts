import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { describe, expect, it, onTestFinished } from "vitest";
import { endedPrompt, jobsOf, KiroJobs, readProcs, tasksMessage, type CallWindow, type ProcRow } from "./kiro-jobs";
import { isAmbient, taskOf } from "./rest-verdict";

const T = 1_800_000_000_000;
const row = (pid: number, ppid: number, startMs: number, more: Partial<ProcRow> = {}): ProcRow => ({ pid, ppid, pgid: pid, startMs, own: true, ...more });
const call = (from: number, to: number | null, label = "Start the dev server"): CallWindow => ({ id: `run_command_${from}`, label, from, to });

// The pod as a Kiro runner sees it: PID 1 the pod's shell, the runner at 7, kiro-cli beneath it.
const POD = [row(1, 0, T - 60_000), row(7, 1, T - 59_000, { pgid: 1 }), row(22, 7, T - 58_000, { pgid: 1 })];

describe("a Kiro session's jobs (AFK-10255)", () => {
  it("counts a process group outside the runner's tree that started during a Bash call, named by the call", () => {
    const rows = [...POD, row(300, 1, T + 500, { pgid: 290 }), row(301, 300, T + 9_000, { pgid: 290 })];
    expect(jobsOf(rows, 7, [call(T, T + 1_000)])).toEqual([{ pgid: 290, label: "Start the dev server" }]);
  });

  it("counts nothing beneath the runner, PID 1, what started outside every call, or another container's process", () => {
    const rows = [
      ...POD,
      // A call still running, beneath kiro-cli.
      row(40, 22, T + 200, { pgid: 40 }),
      // Something kiro-cli left outside its tree between calls.
      row(50, 1, T + 30_000),
      // A sidecar sharing the pod's process namespace.
      row(60, 1, T + 300, { own: false }),
    ];
    expect(jobsOf(rows, 7, [call(T, T + 1_000)])).toEqual([]);
  });

  it("takes a call still open, and a start just either side of its window", () => {
    const rows = [...POD, row(80, 1, T - 1_500), row(90, 1, T + 50_000)];
    expect(jobsOf(rows, 7, [call(T, T + 1_000, "Typecheck"), call(T + 40_000, null, "Install")])).toEqual([
      { pgid: 80, label: "Typecheck" },
      { pgid: 90, label: "Install" },
    ]);
  });

  it("sends the hub a change only when the list changes, and says which jobs ended", () => {
    let now = T;
    let rows: ProcRow[] = POD;
    const jobs = new KiroJobs({ root: 7, now: () => now, read: () => rows });
    jobs.observe({ type: "assistant", message: { content: [{ type: "tool_use", id: "run_command_1", name: "Bash", input: { command: "pnpm dev > dev.log 2>&1 &", run_in_background: true } }] } });
    now = T + 400;
    rows = [...POD, row(300, 1, T + 200)];
    jobs.observe({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "run_command_1", content: [] }] } });
    expect(jobs.poll()).toEqual({
      changed: { type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "kiro-job-300", task_type: "local_bash", description: "pnpm dev > dev.log 2>&1 &" }] },
      ended: [],
    });
    expect(jobs.poll()).toEqual({ changed: null, ended: [] });
    rows = POD;
    expect(jobs.poll()).toEqual({ changed: { type: "system", subtype: "background_tasks_changed", tasks: [] }, ended: [{ pgid: 300, label: "pnpm dev > dev.log 2>&1 &" }] });
    expect(jobs.poll()).toEqual({ changed: null, ended: [] });
  });

  it("reads nothing before a Bash call, and changes nothing where there is no /proc", () => {
    let reads = 0;
    const jobs = new KiroJobs({ root: 7, read: () => (reads++, null) });
    expect(jobs.poll()).toEqual({ changed: null, ended: [] });
    expect(reads).toBe(0);
    jobs.observe({ type: "assistant", message: { content: [{ type: "tool_use", id: "a", name: "Bash", input: { command: "sleep 9 &" } }] } });
    expect(jobs.poll()).toEqual({ changed: null, ended: [] });
    expect(reads).toBe(1);
  });

  it("gives the hub a task that keeps the session from reading as quiet, as a Claude Code task does", () => {
    const tasks = (tasksMessage([{ pgid: 5, label: "Serve the copy" }]).tasks as Parameters<typeof taskOf>[0][]).map(taskOf);
    expect(tasks).toEqual([{ taskType: "local_bash", description: "Serve the copy", ambient: undefined }]);
    expect(tasks.some((t) => !isAmbient(t))).toBe(true);
  });

  it("wakes the session with a prompt naming what ended", () => {
    expect(endedPrompt([{ pgid: 5, label: "Serve the copy" }]).message.content).toBe(
      'afk: the background job "Serve the copy" you started has exited. Read its output or its log to see how it went, then carry on.',
    );
  });

  it.runIf(existsSync("/proc/self/stat"))("reads a real job that a shell call backgrounds as KAS runs one, until it exits", async () => {
    // The suite runs other files beside this one, in this container, and any detached process one starts while
    // the call is open would read as a job (AFK-12746). So the reader sees the real `/proc`, kept to this
    // worker's own row and the process groups this case starts as the session's.
    const ours = new Set<number>();
    const read = () => readProcs()?.filter((r) => r.pid === process.pid || ours.has(r.pgid)) ?? null;
    // `/proc`'s start times are the kernel's real clock, so the windows are too: a moved `Date.now` would put the job outside every call.
    const jobs = new KiroJobs({ root: process.pid, now: () => performance.timeOrigin + performance.now(), read });
    jobs.observe({ type: "assistant", message: { content: [{ type: "tool_use", id: "run_command_real", name: "Bash", input: { command: "sleep 30 > /dev/null 2>&1 &", description: "Sleep in the background" } }] } });
    // KAS's `bash -c`, in a process group of its own, returning once its output closes.
    const background = async () => {
      const shell = spawn("bash", ["-c", "sleep 30 > /dev/null 2>&1 & echo $!"], { cwd: tmpdir(), detached: true, stdio: ["ignore", "pipe", "ignore"] });
      let out = "";
      shell.stdout.on("data", (d) => (out += d));
      await new Promise((resolve) => shell.on("close", resolve));
      const sleeper = Number(out.trim());
      onTestFinished(() => {
        try {
          process.kill(sleeper, "SIGKILL");
        } catch {
          // Already gone.
        }
      });
      return { shell, sleeper };
    };
    const { shell, sleeper } = await background();
    ours.add(shell.pid!);
    // Another file's detached process, started while the call is open: the race the filtered read closes.
    await background();
    jobs.observe({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "run_command_real", content: [] }] } });
    // A foreground call still running is beneath the reader, so it is no job.
    const foreground = spawn("sleep", ["30"], { cwd: tmpdir(), detached: true, stdio: "ignore" });
    ours.add(foreground.pid!);
    onTestFinished(() => void foreground.kill("SIGKILL"));
    const running = jobs.poll();
    expect(running.changed).toEqual({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: `kiro-job-${shell.pid}`, task_type: "local_bash", description: "Sleep in the background" }] });
    expect(readProcs()!.find((r) => r.pid === sleeper)?.pgid).toBe(shell.pid);
    process.kill(sleeper, "SIGKILL");
    for (let i = 0; i < 50 && readProcs()!.some((r) => r.pid === sleeper); i++) await new Promise((r) => setTimeout(r, 100));
    expect(jobs.poll()).toEqual({ changed: { type: "system", subtype: "background_tasks_changed", tasks: [] }, ended: [{ pgid: shell.pid, label: "Sleep in the background" }] });
  });
});
