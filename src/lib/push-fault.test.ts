import { describe, expect, it } from "vitest";
import { requestIdOf, serverFaultOf } from "./push-fault";

describe("serverFaultOf (AFK-4946)", () => {
  it("names the server's own faults, as GitHub gave them on 29 Oct, 4 Nov and 5 Nov 2026", () => {
    expect(serverFaultOf("!\trefs/heads/main:refs/heads/main\t[remote rejected] (Internal Server Error)")).toBe("Internal Server Error");
    expect(serverFaultOf("! [remote rejected] main -> main (failure)")).toBe("failure");
    expect(serverFaultOf("!\trefs/heads/main:refs/heads/main\t[remote rejected] (fatal error in commit_refs_rules)")).toBe("fatal error in commit_refs_rules");
    expect(serverFaultOf("error: RPC failed; HTTP 502 curl 22 The requested URL returned error: 502")).toBe("HTTP 502");
    expect(serverFaultOf("fatal: unable to access 'https://github.com/acme/x.git/': The requested URL returned error: 503")).toBe("HTTP 503");
  });

  it("never names a refusal of what was pushed", () => {
    expect(serverFaultOf("!\trefs/heads/main:refs/heads/main\t[rejected] (non-fast-forward)")).toBeNull();
    expect(serverFaultOf("! [rejected] main -> main (fetch first)")).toBeNull();
    expect(serverFaultOf("! [remote rejected] main -> main (push declined due to repository rule violations)")).toBeNull();
    expect(serverFaultOf("! [remote rejected] main -> main (protected branch hook declined)")).toBeNull();
    expect(serverFaultOf("! [remote rejected] main -> main (pre-receive hook declined)")).toBeNull();
    expect(serverFaultOf("The requested URL returned error: 403")).toBeNull();
    expect(serverFaultOf("remote: Repository not found.")).toBeNull();
  });

  it("reads GitHub's Request ID where it gave one", () => {
    expect(requestIdOf("remote: Internal Server Error\nremote: Request ID: C0DE:1234:ABCD5678:9EF0:6543210F")).toBe("C0DE:1234:ABCD5678:9EF0:6543210F");
    expect(requestIdOf("[remote rejected] (failure)")).toBeNull();
  });
});
