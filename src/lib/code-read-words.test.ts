import { describe, expect, it } from "vitest";
import { codeReadLines } from "./code-read-words";

/** AFK-9815: the briefing's sources line for a client's code, in the words its table and AFK-9778's ruling settled. */
describe("the briefing's code sources line", () => {
  const github = { owner: "acme", host: "github.com", repos: "all" as const, classic: false, fenced: false };

  it("says every repo under the owner, how to clone it, and that GraphQL and a write are refused", () => {
    expect(codeReadLines("Acme", [github])).toEqual([
      "You may read Acme's code, read-only: every repo under acme on GitHub. Clone it with `git clone https://github.com/acme/<repo>`, or use `gh`. The gateway puts the key in, and refuses a write and GraphQL. Use `gh api` on REST paths: `gh pr` and `gh repo view` go through GraphQL and fail.",
    ]);
  });

  it("holds a classic token's search to the owner, some repos' to them, and says a fenced owner's search goes out with no key", () => {
    expect(codeReadLines("Acme", [{ ...github, classic: true }])[0]).toMatch(/fail\. Search only with `org:acme`\. A search naming another owner goes out with no key\.$/);
    expect(codeReadLines("Acme", [{ ...github, repos: ["app", "lib"] }])[0]).toMatch(/read-only: acme\/app and acme\/lib on GitHub\. .* Search only with `repo:` naming one of them\.$/);
    expect(codeReadLines("Acme", [{ ...github, classic: true, fenced: true }])[0]).toMatch(/fail\. Search under acme goes out with no key\.$/);
  });

  it("says another git host's repos, with no gh", () => {
    expect(codeReadLines("Acme", [{ owner: null, host: "gitlab.acme.dev", repos: ["pay/api"], classic: false, fenced: false }])).toEqual([
      "You may read Acme's code, read-only: pay/api on gitlab.acme.dev. Clone it with `git clone https://gitlab.acme.dev/<repo>`. The gateway puts the key in, and refuses a write.",
    ]);
    expect(codeReadLines("Acme", [])).toEqual([]);
  });
});
