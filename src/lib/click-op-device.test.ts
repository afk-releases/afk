import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { awsStartUrl } from "./aws-names";
import {
  awsEnv,
  awsProvider,
  awsSsoRefusal,
  providerFor,
  runHostsOf,
  type AwsSso,
  DEVICE_CODE_PROVIDERS,
  deviceCodePlatforms,
  deviceProviderNamed,
  deviceProvidersHere,
  ownHostRefusal,
  laterReading,
  readRun,
  RUN_CODE,
  RUN_CODE_DIR,
  RUN_CODE_WAIT_S,
  runEntrypoint,
  runReach,
  RUN_OUTPUT_CHARS,
  scriptLines,
  scriptOutput,
  STAND_IN_DEVICE_PAGE,
  standInCodeBackProvider,
  standInProvider,
  trustedDeviceLink,
  type DeviceCodeProvider,
} from "@/lib/click-op-device";
import { DEVICE_CODE_PLATFORMS, STAND_IN_PATH } from "@/lib/click-op-platforms";
import { CODE_BACK_PROVIDERS } from "@/lib/click-op";

/*
 * AFK-10223: the providers a click op's run signs in with, how afk reads
 * the code and the link from the run's output, and afk's fixed entrypoint,
 * run in a shell as the pod runs it. Criteria 2, 3, 4, 5 and 10.
 */
const azure = deviceProviderNamed("Azure", DEVICE_CODE_PROVIDERS)!;
const github = deviceProviderNamed("GitHub", DEVICE_CODE_PROVIDERS)!;
const ORIGIN = "https://do-copy-fixture.example.test";

function inTmp<T>(f: (dir: string) => T): T {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-run-"));
  try {
    return f(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("the providers a run signs in with (criteria 2 and 10)", () => {
  it("holds Azure, GitHub and AWS on (AFK-10227), and Google (AFK-11666)", () => {
    expect(DEVICE_CODE_PROVIDERS.filter((p) => !p.off).map((p) => p.name)).toEqual(["Azure", "GitHub", "AWS", "Google"]);
    expect(DEVICE_CODE_PROVIDERS.filter((p) => p.off)).toEqual([]);
  });

  it("names the rows switched on to the briefs, so switching one on or off reaches them (criterion 13)", () => {
    expect(DEVICE_CODE_PLATFORMS).toEqual(["Azure", "GitHub", "AWS", "Google"]);
    const googleOff = DEVICE_CODE_PROVIDERS.map((p) => (p.name === "Google" ? { ...p, off: "not yet" } : p));
    expect(deviceCodePlatforms(googleOff)).toEqual(["Azure", "GitHub", "AWS"]);
    const githubOff = DEVICE_CODE_PROVIDERS.map((p) => (p.name === "GitHub" ? { ...p, off: "not yet" } : p));
    expect(deviceCodePlatforms(githubOff)).toEqual(["Azure", "AWS", "Google"]);
  });

  it("keeps the stand-in's device page under the stand-in platform's own paths", () => {
    expect(STAND_IN_DEVICE_PAGE.startsWith(STAND_IN_PATH)).toBe(true);
  });

  it("holds a copy's stand-in only on a copy", () => {
    expect(deviceProvidersHere(ORIGIN, { AFK_TIER: "1" }).map((p) => p.name)).toContain("Stand-in");
    expect(deviceProvidersHere(ORIGIN, {}).map((p) => p.name)).not.toContain("Stand-in");
    // A full copy's hub, by the chart's standIns (AFK-10899), as the platforms' list reads it.
    expect(deviceProvidersHere(ORIGIN, { AFK_STAND_INS: "1" }).map((p) => p.name)).toContain("Stand-in");
    expect(deviceProvidersHere(ORIGIN, { AFK_STAND_INS: "0", AFK_REAL_BOARD: "false" }).map((p) => p.name)).not.toContain("Stand-in");
    expect(deviceProvidersHere(null, { AFK_STAND_INS: "1" }).map((p) => p.name)).not.toContain("Stand-in");
  });

  it("signs in with each platform's own command line, by device code", () => {
    expect(azure.signIn).toBe("az login --use-device-code --allow-no-subscriptions --output none");
    expect(github.signIn).toContain("gh auth login --hostname github.com --git-protocol https --web");
  });
});

describe("a verification link (criterion 3)", () => {
  it("is shown where it names one of its provider's pages, whole, without its query", () => {
    expect(trustedDeviceLink("https://microsoft.com/devicelogin", azure)).toBe("https://microsoft.com/devicelogin");
    expect(trustedDeviceLink("https://login.microsoft.com/device", azure)).toBe("https://login.microsoft.com/device");
    expect(trustedDeviceLink("https://github.com/login/device/", github)).toBe("https://github.com/login/device");
    expect(trustedDeviceLink("https://github.com/login/device?skip_account_picker=true", github)).toBe("https://github.com/login/device");
  });

  it.each([
    ["another host", "https://microsoft.com.evil.example/devicelogin"],
    ["a suffix of the host", "https://evilmicrosoft.com/devicelogin"],
    ["plain http", "http://microsoft.com/devicelogin"],
    ["a port", "https://microsoft.com:8443/devicelogin"],
    ["credentials", "https://user:pass@microsoft.com/devicelogin"],
    ["another path", "https://microsoft.com/devicelogin/../phish"],
    ["another provider's page", "https://github.com/login/device"],
    ["no link at all", "not a link"],
  ])("is refused on %s", (_why, link) => {
    expect(trustedDeviceLink(link, azure)).toBeNull();
  });
});

describe("reading a run's output (criteria 3 and 9)", () => {
  const az = "To sign in, use a web browser to open the page https://microsoft.com/devicelogin and enter the code F4TQ8MWZK to authenticate.";

  it("reads Azure's code and page", () => {
    expect(readRun(az, azure)).toMatchObject({ shown: { code: "F4TQ8MWZK", link: "https://microsoft.com/devicelogin" }, untrusted: false, signedIn: false });
  });

  it("reads GitHub's code and page", () => {
    const gh = "! First copy your one-time code: AB12-CD34\nOpen this URL to continue in your web browser: https://github.com/login/device";
    expect(readRun(gh, github).shown).toEqual({ code: "AB12-CD34", link: "https://github.com/login/device" });
  });

  it("shows nothing, and says so, where the code comes with no page of the provider's", () => {
    const r = readRun(az.replace("https://microsoft.com/devicelogin", "https://login.evil.example/devicelogin"), azure);
    expect(r).toMatchObject({ shown: null, untrusted: true });
  });

  it("reads no code from anything printed after the sign-in", () => {
    const r = readRun(["afk-run: signed-in", az].join("\n"), azure);
    expect(r).toMatchObject({ shown: null, untrusted: false, signedIn: true });
  });

  it("reads the entrypoint's marks: the account, the wrong account and the exit", () => {
    const r = readRun([az, "afk-run: signed-in", "afk-run: account ops@fixture.example.test", "afk-run: script", "afk-run: exit 3"].join("\n"), azure);
    expect(r).toMatchObject({ signedIn: true, account: "ops@fixture.example.test", wrongAccount: false, exit: 3 });
  });

  it("knows Entra's refusals by their codes", () => {
    expect(readRun(`${az}\nAADSTS530035: blocked by security defaults`, azure).refusal).toBe("security-defaults");
    expect(readRun(`${az}\nAADSTS53003: blocked by Conditional Access`, azure).refusal).toBe("conditional-access");
  });
});

describe("what the pane names before Approve (criterion 4)", () => {
  it("names the page the sign-in opens and every host the run reaches, its provider's alone", () => {
    expect(runReach({ platform: "Azure", hosts: ["graph.microsoft.com"], signIn: { kind: "device_code", provider: "Azure" } })).toEqual({
      signsInAt: "microsoft.com/devicelogin",
      reaches: ["login.microsoftonline.com", "management.azure.com", "graph.microsoft.com"],
    });
  });

  it("names a copy's stand-in at the click op's own host", () => {
    expect(runReach({ platform: "Stand-in", hosts: ["do-copy-fixture.example.test"], signIn: { kind: "device_code", provider: "Stand-in" } })).toEqual({
      signsInAt: "do-copy-fixture.example.test/stand-in/device",
      reaches: ["do-copy-fixture.example.test"],
    });
  });
});

/** The entrypoint as the pod runs it, with a stand-in command line that signs in as `account`, its script at `dir`. */
function runIn(dir: string, account: string, approved: string, signInOk = true): { log: string; ran: boolean; code: number } {
  const provider: DeviceCodeProvider = {
    ...standInProvider(ORIGIN),
    signIn: signInOk ? `echo 'To sign in, open ${ORIGIN}/stand-in/device and enter the code ABCD-EFGH to authenticate.' >&2; echo stdout-token` : "false",
    account: `echo ${account}`,
    signOut: `touch ${dir}/signed-out`,
  };
  const entry = runEntrypoint(provider).replaceAll("/afk-run/script", `${dir}/script`);
  writeFileSync(path.join(dir, "entrypoint.sh"), entry);
  writeFileSync(path.join(dir, "script"), `#!/bin/sh\ntouch ${dir}/ran\necho the-script-said-this\necho 'afk-run: exit 0' >&2\nprintf 'no newline'\nexit 4\n`);
  chmodSync(path.join(dir, "script"), 0o755);
  const r = spawnSync("sh", [path.join(dir, "entrypoint.sh")], { cwd: dir, env: { NODE_ENV: "test", PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, AFK_ACCOUNT: approved }, encoding: "utf8" });
  const log = `${r.stdout}${r.stderr}`;
  const code = r.status ?? -1;
  return { log, ran: existsSync(path.join(dir, "ran")), code };
}

const AWS: AwsSso = { startUrl: "https://fixture-sso.awsapps.com/start", region: "eu-west-2", accountId: "123456789012", role: "FixtureOperator" };

describe("an AWS run's sign-in (AFK-10227, criteria 3 and 4)", () => {
  const aws = awsProvider(AWS);

  it("shows only its start URL's device page or its region's, matched whole", () => {
    expect(trustedDeviceLink("https://fixture-sso.awsapps.com/start/#/device", aws)).toBe("https://fixture-sso.awsapps.com/start#/device");
    expect(trustedDeviceLink("https://device.sso.eu-west-2.amazonaws.com/?user_code=ABCD-EFGH", aws)).toBe("https://device.sso.eu-west-2.amazonaws.com");
    expect(trustedDeviceLink("https://device.sso.us-east-1.amazonaws.com/", aws)).toBeNull();
    expect(trustedDeviceLink("https://other-sso.awsapps.com/start/#/device", aws)).toBeNull();
    expect(trustedDeviceLink("https://fixture-sso.awsapps.com/start/#/elsewhere", aws)).toBeNull();
  });

  it("reads the code and the page as the aws command line prints them", () => {
    const printed = [
      "Browser will not be automatically opened.",
      "Please visit the following URL:",
      "",
      "https://device.sso.eu-west-2.amazonaws.com/",
      "",
      "Then enter the code:",
      "",
      "QCFK-N451",
      "",
      "Alternatively, you may visit the following URL which will autofill the code upon loading:",
      "https://device.sso.eu-west-2.amazonaws.com/?user_code=QCFK-N451",
    ].join("\n");
    expect(readRun(printed, aws)).toMatchObject({ shown: { code: "QCFK-N451", link: "https://device.sso.eu-west-2.amazonaws.com" }, untrusted: false });
  });

  it("reaches its region's sign-in and STS hosts, and service endpoints the click op adds, never a customer's host under amazonaws.com", () => {
    expect(aws.hosts).toEqual(["oidc.eu-west-2.amazonaws.com", "portal.sso.eu-west-2.amazonaws.com", "sts.eu-west-2.amazonaws.com"]);
    expect(ownHostRefusal(aws, ["iam.amazonaws.com", "s3.eu-west-2.amazonaws.com", "sts.eu-west-2.amazonaws.com"])).toBeNull();
    for (const host of ["fixture-bucket.s3.amazonaws.com", "fixture-bucket.s3.eu-west-2.amazonaws.com", "abc123.execute-api.eu-west-2.amazonaws.com", "fixture-lb-1.eu-west-2.elb.amazonaws.com", "ec2-1-2-3-4.compute-1.amazonaws.com", "amazonaws.com", "iam.amazonaws.com.evil.example"]) {
      expect(ownHostRefusal(aws, [host]), host).toContain(`not ${host}`);
    }
    expect(runHostsOf(aws, ["IAM.amazonaws.com", "sts.eu-west-2.amazonaws.com"])).toEqual([...aws.hosts, "iam.amazonaws.com"]);
  });

  it("is worked out from the click op's own sign-in, and refused without one", () => {
    expect(providerFor({ provider: "AWS", aws: AWS }, DEVICE_CODE_PROVIDERS)).toMatchObject({ name: "AWS", verification: ["https://fixture-sso.awsapps.com/start#/device", "https://device.sso.eu-west-2.amazonaws.com"] });
    expect(providerFor({ provider: "AWS" }, DEVICE_CODE_PROVIDERS)).toEqual({ refused: expect.stringMatching(/names its IAM Identity Center sign-in/) });
    expect(providerFor({ provider: "Azure", aws: AWS }, DEVICE_CODE_PROVIDERS)).toEqual({ refused: "aws goes only with an AWS run, not Azure's" });
    expect(awsSsoRefusal({ ...AWS, role: "a b" })).toMatch(/is not a permission set's name/);
    expect(awsStartUrl("HTTPS://Fixture-SSO.awsapps.com/start#/")).toBe("https://fixture-sso.awsapps.com/start");
    // AWS's names have one decider, kiro-signin.ts's too (AFK-11874): no ISO Region, whose hosts aren't under amazonaws.com, and no start URL label ending in a hyphen.
    expect(awsSsoRefusal({ ...AWS, region: "us-isob-east-1" })).toBe("us-isob-east-1 is not an AWS region");
    expect(awsSsoRefusal({ ...AWS, startUrl: "https://fixture-.awsapps.com/start" })).toMatch(/is not an IAM Identity Center start URL/);
  });

  it("names its start URL's page and every host before Approve", () => {
    expect(runReach({ platform: "AWS", hosts: ["iam.amazonaws.com"], signIn: { kind: "device_code", provider: "AWS", aws: AWS } })).toEqual({
      signsInAt: "fixture-sso.awsapps.com/start#/device",
      reaches: ["oidc.eu-west-2.amazonaws.com", "portal.sso.eu-west-2.amazonaws.com", "sts.eu-west-2.amazonaws.com", "iam.amazonaws.com"],
    });
  });

  it("writes its config into the run's home, signs in by device code, reads the Identity Center user and runs the script as the profile, in a shell", () =>
    inTmp((dir) => {
      // A stand-in aws on the PATH: what the command line prints and does, the config it was given kept for the test.
      const bin = path.join(dir, "bin");
      mkdirSync(bin);
      writeFileSync(
        path.join(bin, "aws"),
        [
          "#!/bin/sh",
          'case "$1 $2" in',
          `"sso login") cp "$HOME/.aws/config" ${dir}/config-seen; echo "$*" > ${dir}/login-args; printf 'Please visit the following URL:\\n\\nhttps://device.sso.eu-west-2.amazonaws.com/\\n\\nThen enter the code:\\n\\nQCFK-N451\\n' ;;`,
          `"sts get-caller-identity") echo "arn:aws:sts::123456789012:assumed-role/AWSReservedSSO_FixtureOperator_0a1b2c/fixture-admin" ;;`,
          `"sso logout") touch ${dir}/signed-out ;;`,
          "esac",
          "",
        ].join("\n"),
      );
      chmodSync(path.join(bin, "aws"), 0o755);
      const entry = runEntrypoint(aws).replaceAll("/afk-run/script", `${dir}/script`);
      writeFileSync(path.join(dir, "entrypoint.sh"), entry);
      writeFileSync(path.join(dir, "script"), `#!/bin/sh\necho "profile $AWS_PROFILE"\n`);
      chmodSync(path.join(dir, "script"), 0o755);
      const r = spawnSync("sh", [path.join(dir, "entrypoint.sh")], {
        cwd: dir,
        env: { NODE_ENV: "test", PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`, HOME: dir, AFK_ACCOUNT: "Fixture-Admin", ...awsEnv(AWS) },
        encoding: "utf8",
      });
      const log = `${r.stdout}${r.stderr}`;
      expect(readFileSync(path.join(dir, "config-seen"), "utf8")).toBe(
        [
          "[sso-session afk]",
          "sso_start_url = https://fixture-sso.awsapps.com/start",
          "sso_region = eu-west-2",
          "sso_registration_scopes = sso:account:access",
          "",
          "[profile afk]",
          "sso_session = afk",
          "sso_account_id = 123456789012",
          "sso_role_name = FixtureOperator",
          "region = eu-west-2",
          "",
        ].join("\n"),
      );
      expect(readFileSync(path.join(dir, "login-args"), "utf8").trim()).toBe("sso login --sso-session afk --use-device-code --no-browser");
      expect(readRun(log, aws)).toMatchObject({ shown: { code: "QCFK-N451" }, signedIn: true, account: "fixture-admin", wrongAccount: false, exit: 0 });
      expect(scriptOutput(log)).toBe("profile afk");
      expect(existsSync(path.join(dir, "signed-out"))).toBe(true);
    }));
});

describe("a run's script output (AFK-10227)", () => {
  it("is the prefixed lines alone, never the sign-in's or afk's markers", () => {
    const out = ["To sign in, enter the code ABCD-EFGH", "afk-run: signed-in", "afk-out| one", "afk-out| ", "afk-run: exit 0"].join("\n");
    expect(scriptLines(out)).toEqual(["one", ""]);
    expect(scriptOutput(out)).toBe("one\n");
    expect(scriptOutput("afk-run: signed-in\nafk-run: exit 0")).toBeNull();
  });

  it("keeps the last of a long output, from a whole line", () => {
    const lines = Array.from({ length: 2000 }, (_, i) => `afk-out| line ${i} ${"x".repeat(40)}`);
    const kept = scriptOutput(lines.join("\n"))!;
    expect(kept.length).toBeLessThanOrEqual(RUN_OUTPUT_CHARS);
    expect(kept.endsWith(`line 1999 ${"x".repeat(40)}`)).toBe(true);
    expect(kept.startsWith("line ")).toBe(true);
  });

  it("keeps what an earlier reading read of the sign-in, and takes the later exit", () => {
    const provider = standInProvider(ORIGIN);
    const first = readRun(`To sign in, open ${ORIGIN}/stand-in/device and enter the code ABCD-EFGH to authenticate.\nafk-run: signed-in\nafk-run: account fixture-admin`, provider);
    const later = laterReading(first, readRun("afk-out| more\nafk-run: exit 0", provider));
    expect(later).toMatchObject({ shown: { code: "ABCD-EFGH" }, signedIn: true, account: "fixture-admin", exit: 0 });
  });
});

// AFK-11666, the Security standard's *Click ops* as AFK-11904 amends it: Google's sign-in hands a code back.
describe("a Google run's sign-in (AFK-11666)", () => {
  const google = deviceProviderNamed("Google", DEVICE_CODE_PROVIDERS)!;
  const query = { response_type: "code", client_id: "32555940559.apps.googleusercontent.com", redirect_uri: "https://sdk.cloud.google.com/authcode.html", scope: "openid https://www.googleapis.com/auth/cloud-platform", state: "s1", code_challenge: "c1", code_challenge_method: "S256" };
  const link = (over: Record<string, string> = {}) => `https://accounts.google.com/o/oauth2/auth?${new URLSearchParams({ ...query, ...over })}`;
  const asks = (l: string) => ["Go to the following link in your browser, and complete the sign-in prompts:", "", `    ${l}`, "", "Once finished, enter the verification code provided in your browser:"].join("\n");

  it("shows only Google's own page for gcloud's own client and redirect, whole with its query", () => {
    expect(trustedDeviceLink(link(), google)).toBe(link());
    expect(trustedDeviceLink(`${link()}#frag`, google)).toBe(link());
    const refused = [
      link({ client_id: "1234.apps.googleusercontent.com" }),
      link({ redirect_uri: "https://evil.example.test/authcode.html" }),
      `${link()}&client_id=1234.apps.googleusercontent.com`,
      link().replace("accounts.google.com", "accounts.google.com.evil.example"),
      link().replace("/o/oauth2/auth", "/o/oauth2/elsewhere"),
      link().replace("https://", "https://user:pw@"),
    ];
    expect(refused.map((l) => trustedDeviceLink(l, google))).toEqual(refused.map(() => null));
  });

  it("reads the link alone, no code, once gcloud asks for the code, and refuses a link of any other page then", () => {
    expect(readRun(asks(link()), google)).toMatchObject({ shown: { code: null, link: link() }, untrusted: false });
    expect(readRun(asks(link({ client_id: "1234.apps.googleusercontent.com" })), google)).toMatchObject({ shown: null, untrusted: true });
    // A reading taken before the link's line came waits rather than refuses.
    expect(readRun("Go to the following link in your browser, and complete the sign-in prompts:\n", google)).toMatchObject({ shown: null, untrusted: false });
  });

  it("reaches oauth2.googleapis.com and one-label googleapis.com hosts the click op adds, never storage, www or a bucket's", () => {
    expect(google.hosts).toEqual(["oauth2.googleapis.com"]);
    expect(ownHostRefusal(google, ["cloudresourcemanager.googleapis.com", "compute.googleapis.com", "iam.googleapis.com"])).toBeNull();
    for (const host of ["storage.googleapis.com", "www.googleapis.com", "firebasestorage.googleapis.com", "content-storage.googleapis.com", "fixture-bucket.storage.googleapis.com", "googleapis.com", "compute.googleapis.com.evil.example", "storage.cloud.google.com"]) {
      expect(ownHostRefusal(google, [host]), host).toContain(`not ${host}`);
    }
  });

  it("names Google's page and every host before Approve", () => {
    expect(runReach({ platform: "Google", hosts: ["compute.googleapis.com"], signIn: { kind: "device_code", provider: "Google" } })).toEqual({ signsInAt: "accounts.google.com/o/oauth2/auth", reaches: ["oauth2.googleapis.com", "compute.googleapis.com"] });
  });

  it("takes a pasted code only of the authorization code's shape", () => {
    expect(RUN_CODE.test(`4/0Ab${"q".repeat(60)}`)).toBe(true);
    for (const bad of ["", "4/0A", "ABCD-EFGH", `4/0Ab${"q".repeat(60)}\nrm -rf /`, `4/0Ab${"q".repeat(60)} x`, `5/0Ab${"q".repeat(60)}`]) expect(RUN_CODE.test(bad), bad).toBe(false);
  });

  /** gcloud, stood in for on the PATH: prints Google's link, reads the code from its stdin, and keeps what it was given for the test. */
  function gcloudIn(dir: string): string {
    const bin = path.join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, "gcloud"),
      [
        "#!/bin/sh",
        'case "$1 $2" in',
        `"auth login") echo "$*" > ${dir}/login-args; printf '%s\\n' 'Go to the following link in your browser, and complete the sign-in prompts:' '' '    ${link()}' '' >&2; IFS= read -r code || true; printf '%s' "$code" > ${dir}/code-read; [ -n "$code" ] || exit 1 ;;`,
        `"config get-value") echo "fixture-admin@example.test" ;;`,
        `"auth revoke") touch ${dir}/signed-out ;;`,
        "esac",
        "",
      ].join("\n"),
    );
    chmodSync(path.join(bin, "gcloud"), 0o755);
    mkdirSync(path.join(dir, "code"));
    writeFileSync(path.join(dir, "script"), "#!/bin/sh\necho listed\n");
    chmodSync(path.join(dir, "script"), 0o755);
    return bin;
  }

  function entry(dir: string, provider: DeviceCodeProvider, waitS = RUN_CODE_WAIT_S): string {
    const text = runEntrypoint(provider).replaceAll("/afk-run/script", `${dir}/script`).replaceAll(`${RUN_CODE_DIR}/`, `${dir}/code/`).replace(`-gt ${RUN_CODE_WAIT_S}`, `-gt ${waitS}`);
    writeFileSync(path.join(dir, "entrypoint.sh"), text);
    return path.join(dir, "entrypoint.sh");
  }

  it("feeds gcloud the code from the run's code Secret once it is written, signs in, checks the account and runs the script, never printing the code", () =>
    inTmp((dir) => {
      const bin = gcloudIn(dir);
      const code = `4/0Ab${"q".repeat(60)}`;
      writeFileSync(path.join(dir, "code", "code"), code);
      const r = spawnSync("sh", [entry(dir, google)], { cwd: dir, env: { NODE_ENV: "test", PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`, HOME: dir, AFK_ACCOUNT: "Fixture-Admin@example.test" }, encoding: "utf8" });
      const log = `${r.stdout}${r.stderr}`;
      const gcloud = { args: readFileSync(path.join(dir, "login-args"), "utf8").trim(), read: readFileSync(path.join(dir, "code-read"), "utf8") };
      expect(gcloud).toEqual({ args: "auth login --no-launch-browser --brief", read: code });
      expect(readRun(log, google)).toMatchObject({ shown: { code: null, link: link() }, signedIn: true, account: "fixture-admin@example.test", wrongAccount: false, exit: 0 });
      expect({ output: scriptOutput(log), printed: log.includes(code), signedOut: existsSync(path.join(dir, "signed-out")) }).toEqual({ output: "listed", printed: false, signedOut: true });
    }));

  it("fails the sign-in, running nothing, where no code comes within its wait", () =>
    inTmp((dir) => {
      const bin = gcloudIn(dir);
      const r = spawnSync("sh", [entry(dir, google, 1)], { cwd: dir, env: { NODE_ENV: "test", PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`, HOME: dir, AFK_ACCOUNT: "fixture-admin@example.test" }, encoding: "utf8" });
      expect(r.status).toBe(2);
      expect(readRun(`${r.stdout}${r.stderr}`, google)).toMatchObject({ signInFailed: true, signedIn: false, exit: null });
    }));

  it("names to the pane exactly the providers whose rows hand a code back", () => {
    const rows = [...DEVICE_CODE_PROVIDERS, standInProvider(ORIGIN), standInCodeBackProvider(ORIGIN)];
    expect(rows.filter((p) => p.codeBack).map((p) => p.name)).toEqual(CODE_BACK_PROVIDERS);
  });

  it("gives a copy's stand-in a code-back row of its own, on its authorize page for its own client and redirect", () => {
    const back = standInCodeBackProvider(ORIGIN);
    expect(back).toMatchObject({ name: "Stand-in code back", image: "node", verification: [`${ORIGIN}/stand-in/authorize`], codeBack: { query: { client_id: "afk-stand-in", redirect_uri: `${ORIGIN}/stand-in/authcode` } } });
    const names = (env: Record<string, string>) => deviceProvidersHere(ORIGIN, env).map((p) => p.name);
    expect({ copy: names({ AFK_TIER: "1" }), elsewhere: names({}).includes("Stand-in code back") }).toEqual({ copy: ["Azure", "GitHub", "AWS", "Google", "Stand-in", "Stand-in code back"], elsewhere: false });
    expect(runEntrypoint(standInProvider(ORIGIN))).not.toContain("afk_code");
  });
});

describe("afk's entrypoint, in a shell (criteria 5, 6 and 9)", () => {
  function inDir<T>(f: (dir: string) => T): T {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-run-"));
    try {
      return f(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("runs the script once the approved account signed in, matched without case, every line it prints prefixed (AFK-10227)", () =>
    inDir((dir) => {
      const r = runIn(dir, "Fixture-Admin", "fixture-admin");
      expect(r.ran).toBe(true);
      expect(r.code).toBe(0);
      expect(r.log).toContain("afk-out| the-script-said-this\nafk-out| afk-run: exit 0\nafk-out| no newline\n");
      expect(r.log.split("\n").filter((l) => l.startsWith("afk-run: exit"))).toEqual(["afk-run: exit 4"]);
      expect(r.log).not.toContain("stdout-token");
      expect(r.log).toContain("afk-run: exit 4");
      expect(existsSync(path.join(dir, "signed-out"))).toBe(true);
    }));

  it("stops before the script where another account signed in, and signs out", () =>
    inDir((dir) => {
      const r = runIn(dir, "fixture-other", "fixture-admin");
      expect(r.ran).toBe(false);
      expect(r.code).toBe(3);
      expect(r.log).toContain("afk-run: account fixture-other");
      expect(r.log).toContain("afk-run: wrong-account");
      expect(existsSync(path.join(dir, "signed-out"))).toBe(true);
    }));

  it("runs nothing where the sign-in failed", () =>
    inDir((dir) => {
      const r = runIn(dir, "fixture-admin", "fixture-admin", false);
      expect(r.ran).toBe(false);
      expect(r.code).toBe(2);
      expect(r.log).toContain("afk-run: sign-in-failed");
    }));

  it("is read back as afk reads a run", () =>
    inDir((dir) => {
      const r = runIn(dir, "fixture-admin", "fixture-admin");
      expect(readRun(r.log, standInProvider(ORIGIN))).toMatchObject({ shown: { code: "ABCD-EFGH", link: `${ORIGIN}/stand-in/device` }, signedIn: true, account: "fixture-admin", exit: 4 });
      expect(scriptOutput(r.log)).toBe("the-script-said-this\nafk-run: exit 0\nno newline");
      expect(readFileSync(path.join(dir, "entrypoint.sh"), "utf8")).not.toContain("AFK_ACCOUNT=");
    }));
});

describe("a run's egress, its provider's hosts alone (criterion 7)", () => {
  const azure = DEVICE_CODE_PROVIDERS.find((p) => p.name === "Azure")!;

  it("takes hosts of its provider's, in any case", () => {
    expect(ownHostRefusal(azure, ["Management.Azure.com", "graph.microsoft.com"])).toBeNull();
    expect(ownHostRefusal(azure, [])).toBeNull();
  });

  it("refuses any host its provider doesn't have, naming it", () => {
    expect(ownHostRefusal(azure, ["management.azure.com", "storage.example.test"])).toBe(
      "a run signed in to Azure reaches Azure's hosts alone (login.microsoftonline.com, management.azure.com, graph.microsoft.com), not storage.example.test",
    );
  });
});
