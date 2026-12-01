<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "afk's controls against ISO 27001, NIST SSDF and OWASP" (220a72c4-9c77-4837-aec0-cf1299ce3d34); change it there. -->

# afk's controls against ISO 27001, NIST SSDF and OWASP

Which framework controls each row of [afk's controls](afks-controls.md) answers, for an assessor who works from one of these frameworks:
- ISO/IEC 27001:2022, Annex A;
- NIST SP 800-218 v1.1, the Secure Software Development Framework (SSDF);
- the OWASP GenAI LLM Top 10 2026, with each risk's number in the archived 2025 list beside it;
- the OWASP Top 10 for Agentic Applications 2026.

It describes afk as it stands on main, for any installation. It names no sector's regulator: an overlay for one sector would sit on top of this.

## How to read it

Each line names a framework control, a verdict, the row of afk's controls that answers it, and the evidence. The row holds the detail; a line here does not restate it. Rows are named by their first column, shortened.

Verdicts:
- **Meets:** a row answers the control as afk ships.
- **In part:** a row answers some of it; the line says what is missing, or what is only a setting.
- **The installation's:** the control is about the organisation that runs afk, its people, premises or agreements. afk neither meets nor fails it.
- **Does not apply:** the control is about something afk does not do.

A control met only where an installation turns a setting on reads **In part**, and the line names the setting. These are afk's own readings against the code, not a certification.

## ISO/IEC 27001:2022 Annex A

### Organisational controls (A.5)

| Control | Verdict | Row, and evidence |
|---|---|---|
| A.5.3 Segregation of duties | Meets | *Separation of duties*: agents write, approver groups checked at answer time, approvals needed per group (`src/lib/approvals.ts`). On a Mac, one person holds every group |
| A.5.7 Threat intelligence | In part | *Vulnerability management*: daily CVE and package feeds against lockfiles, images and afk's components. Wider threat intelligence is the installation's |
| A.5.8 Information security in project management | Meets | *Peer review*, *Secure coding*: every change is a todo, and each passes a Verify against the accepted Security standard before it lands |
| A.5.9 Inventory of information and other associated assets | In part | *Encryption and retention*: [Data protection](../architecture/data-protection.md) inventories what afk stores and where; delivered images are pinned by digest. The installation's wider inventory is its own |
| A.5.12 Classification of information | In part | *Data classification*: a delivered environment's data is kept from sessions. afk has no labelling scheme for repo content, which reaches the model |
| A.5.14 Information transfer | In part | *Endpoint and DLP*: data leaves a session only through the gateway, to allow-listed hosts. *SIEM*: records leave per client, redacted. Leaking through an allowed host remains |
| A.5.15 Access control | Meets | *Named accounts*: one route manifest checks every route, page, stream and git request ([ADR 0077](../adr/0077-what-each-person-can-reach-is-one-route-manifest-checked-at-the-gate-at-the-scope-each-route-touches.md)) |
| A.5.16 Identity management | Meets | *Named accounts*: people through the installation's OpenID Connect provider; each session signs in as itself with a token that expires |
| A.5.17 Authentication information | Meets | *Named accounts*, *Secrets*: credentials in OpenBao by kind; session pods hold placeholders only |
| A.5.18 Access rights | In part | *Named accounts*: roles from the provider's groups. Locking roles to the provider is a setting; periodic access reviews are the installation's |
| A.5.21 Managing information security in the ICT supply chain | In part | *Software intake*: releases pulled and pinned by commit and digest, signed by the hub's OpenBao key, each image carrying an SPDX SBOM and SLSA provenance (`src/lib/release-signing.ts`). Each cell checks the signatures of afk's images at admission, on by default once releases are signed (`cell-agent/release-verify.mts`). Mirroring into the installation's registry is not built |
| A.5.23 Information security for use of cloud services | In part | *Model provider*, *Vendor risk*: afk runs in the installation's own accounts, and the model through a provider it chooses. The cloud agreements are the installation's |
| A.5.24 Information security incident management planning and preparation | In part | *Incident response*: a kill switch and a drill command. The incident plan around them is the installation's |
| A.5.25 Assessment and decision on information security events | In part | *Vulnerability management*, *Goal hijack*: findings wake the Security lead, and transcripts are reviewed after the fact. Triage of SIEM events is the installation's |
| A.5.26 Response to information security incidents | In part | *Incident response*: one act stops every session and refuses sessions' landings and deliveries. The gateway step's timing is not yet measured to the gateway itself |
| A.5.28 Collection of evidence | Meets | *Every act attributable*, *Audit evidence*, *SIEM*: the session record, the audit table and the SIEM copy. An Admin exports a product's month of changes, each joined from its todo to its delivery, as JSON or a page that reads without afk, and each export is itself recorded |
| A.5.29 Information security during disruption | In part | *Exit plan*, *Incident response*: a leader and standby is a setting; while the hub is down, cells keep accepting tokens until it returns |
| A.5.30 ICT readiness for business continuity | In part | *Backup and restore*, *Exit plan*: continuous backups and a restore drill, which nothing schedules |
| A.5.33 Protection of records | Meets | *Audit evidence*, *Encryption and retention*: the record is kept whole by default; keeping less is an Admin's held setting, never inside 90 days for the gateway log. Only an Admin of a product exports its record of changes, redacted, and each download of it is an Exports decision in Audit |
| A.5.34 Privacy and protection of PII | In part | *Secrets*, *Encryption and retention*: redaction targets secrets, not personal data. What personal data a product holds is the installation's |
| A.5.36 Compliance with policies, rules and standards for information security | Meets | *Peer review*, *Secure coding*: each Verify reads the change against the product's accepted standards |
| A.5.37 Documented operating procedures | In part | afk's documents, and each product's Ops policy, which licenses every act an agent takes. The installation's own procedures are its own |

The installation's, with no afk row: A.5.1, A.5.2, A.5.4, A.5.5, A.5.6, A.5.10, A.5.11, A.5.13, A.5.19, A.5.20, A.5.22, A.5.27, A.5.31, A.5.32, A.5.35.

### People controls (A.6)

| Control | Verdict | Row, and evidence |
|---|---|---|
| A.6.8 Information security event reporting | In part | *Vendor risk*: vulnerabilities in afk are reported to its maintainer through GitHub's private vulnerability reporting on afk-releases/afk. Reporting inside an installation is its own |

The installation's: A.6.1 to A.6.7. These are about the people an organisation employs; afk's agents are not employees, and the controls that stand in for screening and terms of employment are the rows on access and containment.

### Physical controls (A.7)

The installation's: A.7.1 to A.7.14. afk runs in the installation's cloud accounts or on its own Macs.

### Technological controls (A.8)

| Control | Verdict | Row, and evidence |
|---|---|---|
| A.8.1 User endpoint devices | In part | *Endpoint and DLP*: a session's endpoint is a pod with one way out. People's own devices are the installation's |
| A.8.2 Privileged access rights | In part | *Privileged access*: sessions reach the control plane only through declared tools. Operators' just-in-time elevation is not built |
| A.8.3 Information access restriction | Meets | *Named accounts*, *Data classification*: roles checked per route; a session reads its own product, and its client's others unless the client keeps them apart; no session reads a delivered environment's Secrets |
| A.8.4 Access to source code | Meets | *Protecting source code*: reads need a role; sessions push only under their own namespace ([ADR 0056](../adr/0056-afk-serves-its-own-git-remote-and-a-session-pushes-only-under-its-own-namespace.md)) |
| A.8.5 Secure authentication | Meets | *Named accounts*: afk verifies the provider's ID token itself and strips identity headers a client sends. Multi-factor authentication is the provider's |
| A.8.6 Capacity management | In part | *Tool misuse*: spend ceilings, account budgets and cell capacity. Watching the hub's own capacity is the installation's |
| A.8.7 Protection against malware | In part | *Endpoint and DLP*, *Segmentation*, *Vulnerability management*: pods, allow-lists and image scanning; the sandboxed runtime is a setting |
| A.8.8 Management of technical vulnerabilities | Meets | *Vulnerability management*: daily scans, with a HIGH or worse finding waking the Security lead |
| A.8.9 Configuration management | Meets | *Change records*, *Security tooling*: Terraform and charts change only by delivery through a chain; guardrail files are listed in `.afk/guardrails.yaml` |
| A.8.10 Information deletion | In part | *Encryption and retention*: whole months of session events and CLI logs are dropped where retention is set; sessions and todos are kept |
| A.8.11 Data masking | In part | *Secrets*: secrets are masked in transcripts, the SIEM export and recordings. Other sensitive data is not |
| A.8.12 Data leakage prevention | In part | *Endpoint and DLP*: one gateway, an allow-list and DNS closed. Leaking through an allowed host remains; running with no public host is not built |
| A.8.13 Information backup | Meets | *Backup and restore*: continuous afk-pg backups and OpenBao snapshots |
| A.8.14 Redundancy of information processing facilities | In part | *Exit plan*: a leader and standby is a setting, off by default, on one node unless mode `nfs` is set |
| A.8.15 Logging | Meets | *SIEM*, *Every act attributable*: every session event, tool call, gateway request and decision is recorded |
| A.8.16 Monitoring activities | In part | *Goal hijack*, *Vulnerability management*: transcript review and the vulnerability monitor. Alerting on the SIEM feed is the installation's |
| A.8.17 Clock synchronization | The installation's | Nodes take time from the cloud; afk's lease reads the database clock ([ADR 0088](../adr/0088-a-hubs-server-is-a-leader-and-a-standby-agreed-through-a-lease-in-its-store.md)) |
| A.8.18 Use of privileged utility programs | Meets | *Privileged access*: declared tools only, each call recorded; a terminal on a hub is for an Admin at All clients |
| A.8.19 Installation of software on operational systems | Meets | *Change records*, *Software intake*: a delivered environment changes only by delivery; afk itself only by Install now of a pinned release |
| A.8.20 Networks security | Meets | *Segmentation*: network policy, mutual TLS at the hub's door, the cell dialling out |
| A.8.21 Security of network services | In part | *Endpoint and DLP*: the gateway logs and filters every request. The cloud's network services are the installation's |
| A.8.22 Segregation of networks | In part | *Segmentation*: session pods reach only the gateway, cell agent and resolver. Separate accounts for hub and cell are built for one cloud and not yet applied |
| A.8.23 Web filtering | Meets | *Endpoint and DLP*: a per-product allow-list, with method and path rules per host ([ADR 0091](../adr/0091-a-products-allow-list-lives-in-afks-store-and-changes-on-the-security-leads-verdict-or-a-persons-edit.md)) |
| A.8.24 Use of cryptography | Meets | *Encryption and retention*: TLS from an internal CA on afk-pg and OpenBao; at rest under the cloud's key service. Host encryption, a customer-managed key and WireGuard are settings |
| A.8.25 Secure development life cycle | Meets | *Peer review*, *Secure coding*, *Testing*: Verify, checks, journeys and a release Verify on every change and delivery |
| A.8.26 Application security requirements | Meets | *Secure coding*: each product has a Security standard that people accept and every Verify reads |
| A.8.27 Secure system architecture and engineering principles | Meets | *Peer review*: a Verify cannot pass a change the accepted architecture does not account for |
| A.8.28 Secure coding | Meets | *Secure coding*, *Protecting source code*: the Security lead's pass, gitleaks at landing |
| A.8.29 Security testing in development and acceptance | In part | *Secure coding*, *Testing*: static analysis, secret and dependency scans, journeys at landing. No dynamic testing or penetration test is built in |
| A.8.30 Outsourced development | Meets | *Separation of duties*, *Peer review*: agents are the developers, directed by todos, reviewed by a Verify, and unable to approve their own work. A DCO sign-off is a setting |
| A.8.31 Separation of development, test and production environments | Meets | *Separate environments*: each piece of work in a session of its own, chains through test before production, throwaway clouds |
| A.8.32 Change management | Meets | *Change records*: delivery chains, with the evidence each step needs |
| A.8.33 Test information | In part | *Data classification*: sessions never read a delivered environment's data. What test data a product uses is the product's |
| A.8.34 Protection of information systems during audit testing | The installation's | |

## NIST SP 800-218 v1.1 (SSDF)

At practice level. A line names the task inside the practice where the gap is.

| Practice | Verdict | Row, and evidence |
|---|---|---|
| PO.1 Define security requirements for software development | Meets | *Secure coding*: the Security standard and the Verification standard, accepted by people and read by every Verify. PO.1.3, passing requirements to suppliers, is the installation's |
| PO.2 Implement roles and responsibilities | In part | *Secure coding*, *Separation of duties*: the Security lead and the approver groups. PO.2.2 (training) and PO.2.3 (management commitment) are the installation's |
| PO.3 Implement supporting toolchains | Meets | *Peer review*, *Secure coding*: checks declared in `.afk/checks.yaml`, the security pass's scanners, declared tools; each leaves its record |
| PO.4 Define and use criteria for software security checks | Meets | *Peer review*: the standards set the criteria; Verify passes, checks and the lander's findings record the evidence |
| PO.5 Implement and maintain secure environments for software development | Meets | *Endpoint and DLP*, *Segmentation*: each session in its own pod behind the gateway. People's own machines are the installation's |
| PS.1 Protect all forms of code from unauthorized access and tampering | Meets | *Protecting source code*, *Break-glass*: namespaced pushes, only the lander moves main, stray writes refused |
| PS.2 Provide a mechanism for verifying software release integrity | Meets | *Software intake*: releases pinned by commit and image digest, and each image and the cell chart signed, with `cosign verify` against the key `release.json` records (docs/INSTALL.md). A hub whose server isn't on OpenBao builds them unsigned, and says so |
| PS.3 Archive and protect each software release | In part | *Software intake*: each delivery records the commit and digests it carried, and each image carries an SPDX SBOM and SLSA provenance (Build L1) in its own index, under the release's signature (PS.3.2) |
| PW.1 Design software to meet security requirements and mitigate security risks | In part | *Peer review*: changes are held to the accepted architecture. PW.1.1, threat modelling of each design, is not a step of its own |
| PW.2 Review the software design to verify compliance with security requirements and risk information | Meets | *Peer review*: a plan becomes a plan only once a plan Verify passes it ([ADR 0097](../adr/0097-a-draft-becomes-a-plan-only-once-a-plan-verify-has-passed-it-as-it-stands.md)), and every change passes a Verify |
| PW.4 Reuse existing, well-secured software when feasible | In part | *Vulnerability management*: dependencies scanned daily. Choosing components is each product's |
| PW.5 Create source code by adhering to secure coding practices | Meets | *Secure coding* |
| PW.6 Configure the compilation, interpreter, and build processes to improve executable security | The installation's | A product's build settings are its own; afk runs the checks the product declares |
| PW.7 Review and/or analyze human-readable code | Meets | *Peer review*, *Secure coding*: a Verify on every change, a release Verify on every range, and Semgrep in the Security lead's pass |
| PW.8 Test executable code | In part | *Testing*: checks and journeys at landing, journeys at delivery where a step asks. No dynamic or fuzz testing is built in |
| PW.9 Configure software to have secure settings by default | In part | Gateway, TLS, network policy and the Security lead are on by default. The guardrail hold, the SIEM export and the sandboxed runtime are settings, off by default |
| RV.1 Identify and confirm vulnerabilities on an ongoing basis | Meets | *Vulnerability management*, *Vendor risk*: daily monitoring, and private reporting to afk's maintainer through GitHub on afk-releases/afk |
| RV.2 Assess, prioritize, and remediate vulnerabilities | Meets | *Vulnerability management*: findings wake the Security lead, who files the fix as work for the line |
| RV.3 Analyze vulnerabilities to identify their root causes | In part | *Vulnerability management*: each finding is fixed where found. RV.3.2, analysing root causes over time, is not a step of its own |

PW.3 was withdrawn in v1.1. SP 800-218A, the profile for generative AI, adds practices for producers of AI models, mostly on training data; afk trains no model, so they do not apply. SP 800-218 Rev. 1 (SSDF 1.2) is a draft.

## OWASP GenAI LLM Top 10 2026

| Risk (2025 number) | Verdict | Row, and evidence |
|---|---|---|
| LLM01 Prompt Injection (LLM01) | In part | *Goal hijack*: the pod is the boundary, research apart from data, other sessions' words marked as theirs, transcript review. Injection that steers code subtly is caught only by checks and the Verify |
| LLM02 Sensitive Information Disclosure (LLM02) | Meets | *Secrets*, *Endpoint and DLP*: redaction at write and read, placeholders in pods, one gateway out |
| LLM03 Excessive Agency (LLM06) | Meets | *Privileged access*, *Tool misuse*, *Security tooling*: declared tools, no credential for delivered environments, held guardrail changes, the kill switch |
| LLM04 Supply Chain (LLM03) | In part | *Software intake*, *Vulnerability management*: daily scans; afk's plugin and MCP servers are set by afk, and its releases are signed with an SBOM and provenance, and each cell checks the signatures at admission |
| LLM05 Data and Model Poisoning (LLM04) | In part | afk trains and tunes no model. *Memory and context*: memory and documents are the surface, and nothing reviews what a session writes there beyond transcript review |
| LLM06 Unbounded Consumption (LLM10) | Meets | *Tool misuse*: the weekly spend ceiling, account budgets, cell capacity, the kill switch |
| LLM07 Misinformation (LLM09) | In part | *Peer review*, *Testing*: code is checked, verified and walked by journeys. Prose in documents is read only by a plan Verify |
| LLM08 Hidden Context Exposure (LLM07, as System Prompt Leakage) | Meets | *Secrets*: prompts carry no secrets, credentials reach a session only as placeholders, and afk's prompts are part of afk's code |
| LLM09 Vector and Embedding Weaknesses (LLM08) | Does not apply | afk uses no vector store or retrieval by embedding |
| LLM10 Improper Output Handling (LLM05) | Meets | *Endpoint and DLP*, *Peer review*: model output runs in a session pod, never on the server, and reaches main only through the Verify, checks and journeys |

## OWASP Top 10 for Agentic Applications 2026

| Risk | Verdict | Row, and evidence |
|---|---|---|
| ASI01 Agent Goal Hijack | In part | *Goal hijack*: as LLM01 |
| ASI02 Tool Misuse and Exploitation | Meets | *Tool misuse*, *Privileged access*: declared tools with argument schemas, fixed to step and job, every call recorded |
| ASI03 Identity and Privilege Abuse | In part | *Named accounts*, *Protecting source code*: per-session tokens that expire and can be revoked, namespaced pushes, job profiles that limit tools. Operators' just-in-time elevation is not built |
| ASI04 Agentic Supply Chain Vulnerabilities | In part | *Software intake*: the plugin and MCP servers are afk's. Sessions also load a repo's own project settings. Releases are signed, and each cell checks the signatures at admission |
| ASI05 Unexpected Code Execution (RCE) | In part | *Segmentation*, *Data classification*: code runs in a pod with one way out, and admission refuses privileged, host and Secret-naming pods. The sandboxed runtime is a setting |
| ASI06 Memory & Context Poisoning | In part | *Memory and context*: memory scoped per product and per client; writes unreviewed |
| ASI07 Insecure Inter-Agent Communication | Meets | *Messages between agents*: a relay within one client, the sender named, never read as consent |
| ASI08 Cascading Failures | Meets | *Tool misuse*, *Incident response*: ceilings, capacity and the kill switch |
| ASI09 Human-Agent Trust Exploitation | In part | *Trusting the agent*: people decide only what is theirs, and cards show what changes. The acceptance rate covers the Security lead's recommendations only |
| ASI10 Rogue Agents | Meets | *Goal hijack*, *Incident response*: transcript review, and a kill switch that is drilled |
