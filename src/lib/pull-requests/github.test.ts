import { describe, expect, it } from "vitest";
import { ConnectionRefused, HostUnresolved } from "../connections/types";
import { AppCallFailed } from "../git-of-record";
import { FetchFailed, GitHubRefused, GitHubUnreached, githubFaultOf, PushFailed } from "./github";

/**
 * Which of GitHub's faults hold a landing as the lander's step (AFK-10615,
 * AFK-10701), and which are the change's.
 */
describe("githubFaultOf", () => {
  const unresolved = new HostUnresolved("github.com doesn't resolve, so afk can't reach it.");
  const inside = new ConnectionRefused("afk sends a credential only to a host on the open web: github.com resolves to a loopback, private, link-local or cluster address.");

  it("reads GitHub's name finding no address as GitHub's, at a call, a push or a fetch, and an inside address as the change's", () => {
    expect(githubFaultOf(unresolved)).toBe("github");
    expect(githubFaultOf(new PushFailed("refused the push", unresolved.message, unresolved))).toBe("github");
    expect(githubFaultOf(new FetchFailed("refused the fetch", unresolved.message, unresolved))).toBe("github");
    expect(githubFaultOf(inside)).toBeNull();
    expect(githubFaultOf(new PushFailed("refused the push", inside.message, inside))).toBeNull();
    expect(githubFaultOf(new FetchFailed("refused the fetch", inside.message, inside))).toBeNull();
  });

  it("reads a fetch git couldn't get through as GitHub's, and one GitHub answered with a 4xx as the change's", () => {
    expect(githubFaultOf(new FetchFailed("refused the fetch", "error: RPC failed; curl 52 Empty reply from server\nfatal: expected flush after ref listing"))).toBe("github");
    expect(githubFaultOf(new FetchFailed("refused the fetch", "error: RPC failed; HTTP 404 curl 22 The requested URL returned error: 404\nfatal: the remote end hung up unexpectedly"))).toBeNull();
    expect(githubFaultOf(new FetchFailed("refused the fetch", "fatal: couldn't find remote ref s/AFK-1/x"))).toBeNull();
    expect(githubFaultOf(new PushFailed("refused the push", "error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403\nfatal: the remote end hung up unexpectedly"))).toBeNull();
  });

  it("reads a push or a fetch GitHub rate-limited (HTTP 429) as GitHub's, as a REST call's 429 is", () => {
    const limited = "error: RPC failed; HTTP 429 curl 22 The requested URL returned error: 429\nfatal: the remote end hung up unexpectedly";
    expect(githubFaultOf(new PushFailed("refused the push", limited))).toBe("github");
    expect(githubFaultOf(new FetchFailed("refused the fetch", limited))).toBe("github");
    expect(githubFaultOf(new GitHubRefused(429, "API rate limit exceeded", "GET /pulls"))).toBe("github");
  });

  it("reads the App's own call as a REST call is, at a call, a push or a fetch, and its installation gone or a permission it lacks as the change's (AFK-10980)", () => {
    const mint = (status: number | null, said: string) => new AppCallFailed(`Minting the App's installation token failed: GitHub said ${status} ${said}`, status, said);
    // Another bundle's copy, by the fields it carries, not by its class (Verification standard 2.15).
    const theirs = (status: number | null, said: string) => Object.assign(new Error(`Listing the App's installations failed: GitHub said ${status} ${said}`), { appCall: true, status, said });
    for (const [status, said] of [[null, ""], [503, "Server Error"], [429, "Too Many Requests"], [403, "API rate limit exceeded for installation ID 7"]] as const) {
      expect(githubFaultOf(mint(status, said))).toBe("github");
      expect(githubFaultOf(new PushFailed("refused the push", said, mint(status, said)))).toBe("github");
      expect(githubFaultOf(new FetchFailed("refused the fetch", said, mint(status, said)))).toBe("github");
    }
    const read: [unknown, "github" | null][] = [
      [mint(404, "Not Found"), null],
      [mint(403, "Resource not accessible by integration"), null],
      [new PushFailed("refused the push", "Not Found", mint(404, "Not Found")), null],
      [theirs(503, "Server Error"), "github"],
      [theirs(null, ""), "github"],
      [new PushFailed("refused the push", "Server Error", theirs(503, "Server Error")), "github"],
      [theirs(404, "Not Found"), null],
    ];
    for (const [e, kind] of read) expect(githubFaultOf(e)).toBe(kind);
  });

  it("keeps AFK-10615's reading of the rest", () => {
    expect(githubFaultOf(new GitHubUnreached("GET /pulls: GitHub wasn't reached"))).toBe("github");
    expect(githubFaultOf(new GitHubRefused(502, "Server Error", "POST /pulls"))).toBe("github");
    expect(githubFaultOf(new GitHubRefused(422, "Validation Failed", "POST /pulls"))).toBeNull();
    expect(githubFaultOf(new Error("anything else"))).toBeNull();
  });
});
