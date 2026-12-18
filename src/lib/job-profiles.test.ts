import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ALTITUDE_JOBS, ROLE_JOBS, ROUND_JOBS, SESSION_JOBS, type SessionJob } from "./domain/jobs";
import { OFF_EXPLORATIONS, REFLESS_JOBS, SCHEDULED_PASS_KINDS, PASS_KINDS, PASS_ROLE } from "./domain/sessions";
import {
  SCHEDULED_PASS_TASK,
  PASS_TASK,
  everyWakeTask,
  TRANSCRIPT_REVIEW_BY_SESSION_WAKE_TASK,
  TRANSCRIPT_REVIEW_WAKE_TASK,
  doFirstPrompt,
  verifyTask,
} from "./wakes";
import {
  CLIENT_JOB_PROFILE,
  JOB_PROFILE,
  PLATFORM_SKILLS,
  isPassJob,
  productJobOf,
  profileOf,
  skillsMissing,
  skillsNamed,
} from "./job-profiles";
import { peerJob, productSessionName } from "./session-name";

const PLUGIN_SKILLS = path.join(import.meta.dirname, "../../plugin/afk/skills");

/* Every wake the platform sends with a fixed task, and the jobs it reaches.
   A wake whose task names a skill its job may not run is AFK-393's bug: the
   UX manager was woken to "use the afk:improve-ux skill" for 34 hours with
   the skill hidden from it, and the commit reviewers were woken to use
   afk:commit-review, which no allowlist named, from AFK-1002 to AFK-1103
   (that review retired in AFK-1751). */
const WAKES: [string, string, readonly SessionJob[]][] = [
  ...PASS_KINDS.map((p): [string, string, readonly SessionJob[]] => [
    `${p} pass`,
    PASS_TASK[p],
    p === "security" || p === "operations" ? [PASS_ROLE[p]] : [PASS_ROLE[p], p],
  ]),
  ...SCHEDULED_PASS_KINDS.map((p): [string, string, readonly SessionJob[]] => [`scheduled ${p} pass`, SCHEDULED_PASS_TASK[p], [PASS_ROLE[p]]]),
  ["transcript review", TRANSCRIPT_REVIEW_WAKE_TASK, ["security_lead"]],
  ["transcript review by read_session", TRANSCRIPT_REVIEW_BY_SESSION_WAKE_TASK, ["security_lead"]],
  ["Do kickoff", doFirstPrompt("AFK-1"), ["do"]],
  ["Verify", verifyTask("AFK-1", { round: 1, repoName: "app", branch: "b", headSha: "a".repeat(40), proof: "ran it", disputes: [], rulings: [] }, []), ["verify"]],
];

describe("a job's profile", () => {
  it("names every session job, and only those", () => {
    expect(Object.keys(JOB_PROFILE).sort()).toEqual([...SESSION_JOBS].sort());
  });

  it.each(WAKES)("gives the %s wake's jobs every skill its task names", (_name, task, jobs) => {
    expect(skillsNamed(task).length).toBeGreaterThan(0);
    for (const job of jobs) expect([job, skillsMissing(JOB_PROFILE[job], task)]).toEqual([job, []]);
  });

  /* The floor under the table above: a new wake registered with a task naming
     a skill no job holds — or no skill afk ships — fails here even before
     anyone adds it to WAKES. */
  it("holds every registered wake task to skills some job may run", () => {
    const held = new Set(Object.values(JOB_PROFILE).flatMap((p) => p.skills));
    for (const task of [...everyWakeTask(), doFirstPrompt("AFK-1")]) {
      for (const skill of skillsNamed(task)) expect([skill, held.has(skill)]).toEqual([skill, true]);
    }
  });

  it("lists only skills the plugin ships", () => {
    for (const skill of Object.values(PLATFORM_SKILLS)) {
      expect([skill, existsSync(path.join(PLUGIN_SKILLS, skill.replace(/^afk:/, ""), "SKILL.md"))]).toEqual([skill, true]);
    }
  });

  it("narrows a Do to do-todo, drawing and grilling", () => {
    expect(JOB_PROFILE.do.skills).toEqual(["afk:do-todo", "afk:design", "afk:grilling", "afk:domain-modeling", "afk:grill-with-docs"]);
    expect(CLIENT_JOB_PROFILE.explore.skills).toEqual(["afk:grilling", "afk:domain-modeling", "afk:grill-with-docs"]);
  });

  it("gives no job the retired afk:commit-review (AFK-1751)", () => {
    for (const job of SESSION_JOBS) expect([job, JOB_PROFILE[job].skills.includes("afk:commit-review")]).toEqual([job, false]);
  });

  it("calls a session what the Inbox and a Do's briefing always have", () => {
    expect(Object.fromEntries(SESSION_JOBS.map((j) => [j, JOB_PROFILE[j].noun]))).toEqual({
      explore: "exploration",
      architecture: "codebase pass",
      ux: "UX pass",
      verify: "Verify",
      product_manager: "product manager",
      ux_manager: "UX manager",
      tech_lead: "tech lead",
      ops_manager: "ops manager",
      security_lead: "security lead",
      delivery_lead: "delivery lead",
      architect: "architect",
      click_op: "click op driver",
      go_ahead: "go-ahead check",
      conversation: "conversation reader",
      do: "Do",
    });
    expect(profileOf({ altitude: "client", job: "explore" }).noun).toBe("exploration");
  });

  it("says which jobs are hand-run passes", () => {
    expect(SESSION_JOBS.filter(isPassJob)).toEqual(["architecture", "ux"]);
    expect(isPassJob(null)).toBe(false);
  });
});

describe("what the store reads of a job (AFK-5227)", () => {
  it("says of each job what its profile's flags say", () => {
    const jobs = Object.keys(JOB_PROFILE) as SessionJob[];
    expect([...ROUND_JOBS].sort()).toEqual(jobs.filter((j) => JOB_PROFILE[j].spendsOnRound).sort());
    expect([...OFF_EXPLORATIONS].sort()).toEqual(jobs.filter((j) => JOB_PROFILE[j].family === "role" || JOB_PROFILE[j].offExplorations).sort());
    expect([...REFLESS_JOBS].sort()).toEqual(jobs.filter((j) => JOB_PROFILE[j].mintsNoRef).sort());
    // Every job a product row can be marked with has a profile.
    for (const job of ALTITUDE_JOBS) expect(Object.hasOwn(JOB_PROFILE, job)).toBe(true);
  });
});

describe("a session row's job", () => {
  it("reads a product row's mark, and an unmarked or unknown one as an exploration", () => {
    for (const job of ALTITUDE_JOBS) expect(productJobOf(job === "explore" ? null : job)).toBe(job);
    expect(productJobOf("explore")).toBe("explore");
    expect(productJobOf("commercial")).toBe("explore");
    expect(productJobOf("do")).toBe("explore");
  });

  /* Session names are what a resume finds and what peers address, so the
     profile must name every job exactly as before it existed (snapshot taken
     on main at 518d4b97, before peerJob read the profile). */
  it("names every job's session byte for byte as it was", () => {
    const named = (mode: string | null) => productSessionName("afk", peerJob("product", mode), "AFK-1");
    expect(Object.fromEntries(ALTITUDE_JOBS.map((j) => [j, named(j === "explore" ? null : j)]))).toEqual({
      explore: "afk/explore/AFK-1",
      architecture: "afk/pass/AFK-1",
      ux: "afk/pass/AFK-1",
      // A Verify is named by the todo it verifies (AFK-1746).
      verify: "afk/verify/AFK-1",
      product_manager: "afk/role/AFK-1",
      ux_manager: "afk/role/AFK-1",
      tech_lead: "afk/role/AFK-1",
      ops_manager: "afk/role/AFK-1",
      security_lead: "afk/role/AFK-1",
      delivery_lead: "afk/role/AFK-1",
      architect: "afk/role/AFK-1",
      // A click op's driver is named by its click op (AFK-10220).
      click_op: "afk/driver/AFK-1",
      // afk's go-ahead check is named by the todo whose plan it answers (AFK-10942).
      go_ahead: "afk/check/AFK-1",
      conversation: "afk/reader/AFK-1",
    });
    expect(named("explore")).toBe("afk/explore/AFK-1");
    expect(productSessionName("afk", peerJob("todo", "do"), "AFK-1")).toBe("afk/do/AFK-1");
    expect(productSessionName("afk", peerJob("todo", "chat"), "AFK-1")).toBe("afk/chat/AFK-1");
    // The spec builders name a session by its profile's family, as peerJob does.
    for (const job of ROLE_JOBS) expect(JOB_PROFILE[job].family).toBe(peerJob("product", job));
    expect(JOB_PROFILE.do.family).toBe(peerJob("todo", "do"));
  });
});
