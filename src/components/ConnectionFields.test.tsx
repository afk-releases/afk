// @vitest-environment jsdom
//
// AFK-9786, AFK-9810. A check's line, as a client's connection dialog and
// New product's rows show it: a login named as signed in, a token the host
// doesn't name as read with one, and a refusal in the destructive colour.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { expectAccessible } from "./test-a11y";
import { CheckLine, CheckResult, lapseWords } from "./ConnectionFields";

afterEach(cleanup);

describe("a check's line", () => {
  it("says whose a token is on Check's line", () => {
    render(
      <>
        <CheckResult checked={{ place: "p", identity: { kind: "user" }, identityLine: "laurence79, a GitHub user", lapsesAt: new Date(2027, 1, 3, 12).toISOString(), public: false }} tool="git" />
        <CheckResult checked={{ place: "p", identity: { kind: "unnamed" }, identityLine: "A token gitlab.acme.dev doesn't name", lapsesAt: null, public: false }} tool="git" />
      </>,
    );
    expect(screen.getByText("Signed in as laurence79, a GitHub user · renew by 3 Feb 2027")).toBeTruthy();
    expect(screen.getByText("Read with a token gitlab.acme.dev doesn't name · no lapse date yet")).toBeTruthy();
  });

  // AFK-10616: a date a person typed comes as the date alone, and reads as that date in every zone; a provider's instant reads as the day it falls on here.
  it("reads a typed lapse date as typed, and a provider's midnight-UTC instant as the reader's own day", () => {
    render(<CheckResult checked={{ place: "p", identity: { kind: "atlassian" }, identityLine: "Sam Okafor, an Atlassian user", lapsesAt: "2027-03-12", public: false }} tool="confluence" />);
    expect(screen.getByText("Signed in as Sam Okafor, an Atlassian user · renew by 12 Mar 2027")).toBeTruthy();
    expect(lapseWords("2027-01-01", "jira")).toBe("renew by 1 Jan 2027");
    expect(lapseWords("2027-12-31", "jira")).toBe("renew by 31 Dec 2027");
    // GitHub's expiry header names midnight UTC: the day before west of UTC, the day itself at UTC and east of it.
    const west = new Date("2027-02-03T00:00:00.000Z").getTimezoneOffset() > 0;
    expect(lapseWords("2027-02-03T00:00:00.000Z", "git")).toBe(west ? "renew by 2 Feb 2027" : "renew by 3 Feb 2027");
  });

  it("says a refusal as an alert, and a pass as a status (Q8)", async () => {
    render(
      <>
        <CheckLine error="GitHub refused the token: it may have lapsed or been revoked." />
        <CheckLine line="afk's reader App can read example/api, and nothing else." />
      </>,
    );
    expect(screen.getByRole("alert").textContent).toBe("GitHub refused the token: it may have lapsed or been revoked.");
    expect(screen.getByRole("status").textContent).toBe("afk's reader App can read example/api, and nothing else.");
    await expectAccessible(document.body, "ConnectionFields");
  });
});
