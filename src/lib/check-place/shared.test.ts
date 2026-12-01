import { describe, expect, it } from "vitest";
import { changedPathsFor, failsOnCode, NETWORK_EXIT, networkFailure } from "./shared";

/** The end of the `terraform` check that failed AFK-2726's landing on 25 Oct, as Terraform wrapped it (AFK-2828). */
const TERRAFORM_REGISTRY_TIMEOUT = `== deploy/terraform/modules/aks-hub/
Initializing modules...
- pool in pool

Initializing provider plugins...
- Reusing previous version of hashicorp/azurerm from the dependency lock file
- Installed azure/azapi v2.13.0 (signed by a HashiCorp partner, key ID 6F0B91BDE98478CF)

Error: Failed to install provider

Error while installing hashicorp/azurerm v4.81.0: could not query provider
registry for registry.terraform.io/hashicorp/azurerm: the request failed
after 2 attempts, please try again later: Get
"https://registry.terraform.io/v1/providers/hashicorp/azurerm/4.81.0/download/linux/arm64":
context deadline exceeded
`;

/** The ends of the two `terraform` checks GitHub's 504 failed on 9 Nov, AFK-4637's and AFK-5552's landings, as Terraform wrapped them (AFK-6219). */
const PROVIDER_DOWNLOAD_504 = `== deploy/terraform/modules/aks-hub/
Initializing provider plugins...
- Reusing previous version of hashicorp/azurerm from the dependency lock file

Error: Failed to install provider

Error while installing azure/azapi v2.13.0: github.com: bad response code:
504
`;
const PROVIDER_CHECKSUMS_504 = `== deploy/terraform/modules/aks-hub/
Initializing provider plugins...

Error: Failed to install provider

Error while installing azure/azapi v2.13.0: could not query provider registry
for registry.terraform.io/azure/azapi: failed to retrieve authentication
checksums for provider: the request failed after 2 attempts, please try again
later: 504 Gateway Timeout returned from github.com
`;

describe("networkFailure", () => {
  it("reads Terraform's registry timeout, wrapped over three lines, as the network", () => {
    const net = networkFailure(TERRAFORM_REGISTRY_TIMEOUT, 1);
    expect(net).toBe(
      'after 2 attempts, please try again later: Get "https://registry.terraform.io/v1/providers/hashicorp/azurerm/4.81.0/download/linux/arm64": context deadline exceeded',
    );
    expect(failsOnCode({ state: "failed", network: net ?? undefined })).toBe(false);
  });

  it("reads it behind Terraform's diagnostic gutter too", () => {
    const boxed = `╷
│ Error: Failed to query available provider packages
│
│ Could not retrieve the list of available versions for provider
│ hashicorp/azurerm: could not query provider registry for
│ registry.terraform.io/hashicorp/azurerm: the request failed after 2
│ attempts, please try again later: Get
│ "https://registry.terraform.io/v1/providers/hashicorp/azurerm/versions":
│ context deadline exceeded (Client.Timeout exceeded while awaiting headers)
╵`;
    expect(networkFailure(boxed, 1)).toMatch(/Get "https:\/\/registry\.terraform\.io\/v1\/providers\/hashicorp\/azurerm\/versions": context deadline exceeded/);
  });

  it("reads a dial timeout Terraform split across lines", () => {
    expect(networkFailure('Get "https://releases.hashicorp.com/x": dial tcp\n1.2.3.4:443: i/o timeout', 1)).toMatch(/dial tcp 1\.2\.3\.4:443: i\/o timeout/);
  });

  it("leaves a suite's own context deadline exceeded to the code", () => {
    expect(networkFailure("--- FAIL: TestQueue (5.00s)\n    queue_test.go:41: context deadline exceeded\nFAIL", 1)).toBeNull();
    expect(networkFailure('Get "http://localhost:8080/health": context deadline exceeded', 1)).toBeNull();
  });

  it("leaves a registry error that isn't a timeout to the code", () => {
    const missing = `Error: Failed to query available provider packages

Could not retrieve the list of available versions for provider
hashicorp/azurerm: provider registry registry.terraform.io does not have a
provider named registry.terraform.io/hashicorp/azurem`;
    expect(networkFailure(missing, 1)).toBeNull();
  });

  it("reads a 5xx GitHub gave a provider install, wrapped either way Terraform says it, as the network (AFK-6219)", () => {
    const download = networkFailure(PROVIDER_DOWNLOAD_504, 1);
    expect(download).toBe("Error while installing azure/azapi v2.13.0: github.com: bad response code: 504");
    expect(failsOnCode({ state: "failed", network: download ?? undefined })).toBe(false);
    const checksums = networkFailure(PROVIDER_CHECKSUMS_504, 1);
    expect(checksums).toMatch(/later: 504 Gateway Timeout returned from github\.com$/);
    expect(failsOnCode({ state: "failed", network: checksums ?? undefined })).toBe(false);
    expect(networkFailure("│ Error while installing hashicorp/azurerm v4.81.0: registry.terraform.io:\n│ bad response code: 502", 1)).toMatch(/bad response code: 502$/);
  });

  it("reads a 408 and a 429 in either shape as the network, as diagrams.sh counts them transient", () => {
    expect(networkFailure(PROVIDER_DOWNLOAD_504.replace("504", "429"), 1)).toMatch(/bad response code: 429$/);
    expect(networkFailure(PROVIDER_CHECKSUMS_504.replace("504 Gateway Timeout", "408 Request Timeout"), 1)).toMatch(/408 Request Timeout returned from github\.com$/);
  });

  it("leaves a 4xx, a missing provider and a checksum mismatch to the code, as AFK-2828 kept them", () => {
    expect(networkFailure(PROVIDER_DOWNLOAD_504.replace("504", "404"), 1)).toBeNull();
    expect(networkFailure(PROVIDER_CHECKSUMS_504.replace("504 Gateway Timeout", "403 Forbidden"), 1)).toBeNull();
    // Terraform's getFile, for an answer it doesn't retry.
    expect(networkFailure(PROVIDER_CHECKSUMS_504.replace("504 Gateway Timeout", "404 Not Found"), 1)).toBeNull();
    const mismatch = `Error: Failed to install provider

Error while installing hashicorp/azurerm v4.81.0: the current package for
registry.terraform.io/hashicorp/azurerm 4.81.0 doesn't match any of the
checksums previously recorded in the dependency lock file`;
    expect(networkFailure(mismatch, 1)).toBeNull();
    expect(networkFailure("Error: Failed to install provider\n\nError while installing hashicorp/azurem v4.81.0: provider not found", 1)).toBeNull();
    // A suite's own server answering 500 is the code's: no named host gave it.
    expect(networkFailure("expected 200, got: 500 Internal Server Error returned from localhost", 1)).toBeNull();
  });

  it("leaves diagrams' own retry line, before a failure of its code, to the code", () => {
    const retried = `diagrams: try 1 of 4 fetching D2 from https://github.com/d2lang/d2/releases/download/v0.9.0/d2-v0.9.0-linux-amd64.tar.gz failed (answered 504), trying again in 2s
docs/diagrams/hub.d2: err: failed to compile: unexpected text after map key`;
    expect(networkFailure(retried, 1)).toBeNull();
  });

  it("still reads a one-line error, and the exit that says the network", () => {
    expect(networkFailure("npm error request to https://registry.npmjs.org/x failed, reason: getaddrinfo EAI_AGAIN registry.npmjs.org", 1)).toMatch(/^npm error request/);
    expect(networkFailure("corepack: offline", NETWORK_EXIT)).toMatch(/^exit 75/);
    expect(networkFailure("check said no", 1)).toBeNull();
  });
});

describe("the list of paths a check is handed (AFK-3257)", () => {
  it("is the landing's, empty with no landing behind the run, and none for a keyed check or a path holding a line break", () => {
    expect(changedPathsFor({ changed: ["a.ts", "b.ts"] }, { key: null })).toEqual({ paths: ["a.ts", "b.ts"], note: null });
    expect(changedPathsFor({}, { key: null })).toEqual({ paths: [], note: null });
    expect(changedPathsFor({ changed: ["a.ts"] }, { key: ["src/**"] })).toEqual({ paths: null, note: null });
    for (const odd of ["two\nlines.txt", "two\rlines.txt"]) {
      expect(changedPathsFor({ changed: ["a.ts", odd] }, { key: null })).toEqual({ paths: null, note: expect.stringContaining("handed no list") });
    }
  });
});
