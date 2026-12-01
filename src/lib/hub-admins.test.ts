// A hub's bootstrap Admins (AFK-1036), read from its chart.

import { describe, expect, it } from "vitest";
import { bootstrapAdmins } from "./hub-admins";

describe("bootstrap Admins", () => {
  const env = {
    AFK_OIDC_ISSUER: "https://login.example/t/v2.0",
    AFK_HUB_ADMINS: JSON.stringify([{ label: "avery@dev-squad.com", subject: "oid-1" }, { subject: "s-2", issuer: "https://other.example" }, { label: "no subject" }]),
  };

  it("reads the chart's admins, each at the hub's issuer unless it names its own", () => {
    expect(bootstrapAdmins(env)).toEqual([
      { issuer: "https://login.example/t/v2.0", subject: "oid-1", label: "avery@dev-squad.com" },
      { issuer: "https://other.example", subject: "s-2", label: "s-2" },
    ]);
    expect(bootstrapAdmins({})).toEqual([]);
    expect(bootstrapAdmins({ AFK_HUB_ADMINS: "not json" })).toEqual([]);
  });
});
