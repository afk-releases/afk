<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "afk on a page: its trust boundaries and data flows" (7abc22f2-8794-4905-8ad1-bf4c1f54e4ea); change it there. -->

# afk on a page: its trust boundaries and data flows

afk as it runs on Kubernetes, a hub and its cells, on one page: what crosses each trust boundary and how, and where each kind of data goes. It names no cloud and no installation, and describes main as it stands; what isn't built yet is on the todo list, not here. On a single Mac afk is one server instead, running sessions as processes with no gateway, and this page doesn't describe that shape. [afk's controls](../security/afks-controls.md) gives each control with its evidence, and [Cells](cells.md) how a cell is made.

## In one paragraph

People decide and agents do. People sign in to the **board** through the installation's own OpenID Connect provider, with roles that can come from its groups. There they say what they want, answer the questions that are theirs, and approve what reaches production. Each piece of work runs as a **session**: Claude Code, unmodified, in a pod of its own in a **cell**, which dials out to its **hub**. A session holds no readable credential and reaches the outside only through the cell's **egress gateway**. The gateway allows only the hosts on the product's allow-list, puts in credentials the session never sees, and logs every request. The model is the provider the installation chooses (an Anthropic API key, a Claude subscription, Amazon Bedrock or Microsoft Foundry), reached through the gateway like any other host. Code reaches the git host only through **afk's GitHub App**, which lands it on **main** after a Verify and the repo's checks: the line is the forge, and people's gate is delivery to production. An installation that wants a person's review before main can have the line land on a branch of its own, which a release pull request a person approves takes into main. Everything any session does is recorded in the hub's **record**, in Postgres, which an installation can export to its SIEM.

```mermaid
flowchart LR
  subgraph PEOPLE["People"]
    MEMBERS["Members: steer and decide"]
    APPROVERS["Approvers: Production, Policy, Guardrail"]
    VIEWERS["Viewers"]
  end
  IDP["The installation's OpenID Connect provider"]
  subgraph HUB["Hub"]
    DOOR["Front door: people by OIDC, cells by client certificate"]
    SERVER["Board server: todos, the lander, deliveries"]
    PG[("Postgres: the record")]
    BAO["OpenBao: secrets"]
    REG["Registry: afk's releases, signed"]
  end
  subgraph CELL["Cell"]
    AGENT["Cell agent: the cell's one link to its hub"]
    SESSION["Session pods: one per session"]
    RESEARCH["Research pods: open web, no data"]
    CHECKS["Check pods: the lander's checks"]
    GW["Egress gateway: allow-list, credentials put in, request log"]
  end
  MODEL["The chosen model provider"]
  HOSTS["Hosts on the product's allow-list"]
  WEB["The open web"]
  subgraph GIT["The git host"]
    MAIN["main: only the App writes"]
    LINE["Optional: the line's own branch"]
  end
  SIEM["SIEM"]
  STORE["Object storage: backups"]
  MEMBERS --> IDP
  APPROVERS --> IDP
  VIEWERS --> IDP
  IDP --> DOOR
  DOOR --> SERVER
  SERVER --> PG
  SERVER --> BAO
  AGENT -->|dials out over mutual TLS| DOOR
  SESSION --> AGENT
  CHECKS --> AGENT
  RESEARCH --> AGENT
  SESSION --> GW
  CHECKS --> GW
  RESEARCH --> GW
  GW --> MODEL
  GW --> HOSTS
  GW -.->|research only| WEB
  SERVER -->|App lands| MAIN
  SERVER -.->|where set, App lands here instead| LINE
  LINE -.->|release pull request, approved by a person| MAIN
  REG -->|pulled, digest and signature checked| AGENT
  SERVER -.->|export, where set| SIEM
  PG -->|continuous backup| STORE
```

## Trust boundaries

| Boundary | What crosses it | How it's authenticated and limited |
|---|---|---|
| **People → the board** | A browser session | Sign-in at the hub's front door, through any OpenID Connect provider. afk verifies the ID token itself, and roles can come from the provider's groups. On a hub the door is the only way in, and the server strips any identity header a client sends. Every route, page, stream and git request is checked against the person's role through one route manifest. A request from another site that would change state is refused. |
| **Cell → hub** | Only the cell agent's calls | The cell dials out to the hub's door over mutual TLS, with a 48-hour client certificate from a CA the hub holds. The hub never dials into the cell. A cell upgrades only to the chart the hub names, and refuses one whose digest differs. Where releases are signed, it also refuses a chart that isn't. |
| **Session pod → anything** | The session's own work | A session pod reaches only the cell agent, the gateway and the cell's own resolver. That resolver answers cluster names and forwards nothing out. Through the agent, the session's token reaches only its own routes, and the session pushes only under its own namespace, `s/<ref>/`. The pod holds no OpenBao token and, by default, no cluster identity: its credentials are placeholders and its own short-lived tokens. A sandboxed runtime for session and check pods is a setting. |
| **Cell → outside** | Requests to listed hosts | Only through the gateway, an explicit proxy that fails closed. Each session has a token of its own, and a request without a valid one is refused. Every product's allow-list is enforced: a host none of its entries names is refused, and so is the cell or a private address. Each listed host is tunnelled, or inspected where a credential is put in or a method or path rule applies. For Amazon Bedrock the gateway signs the request itself, so no cloud key sits in any session. Every request is logged. Checks, builds and environment pods leave the same way. An allow-list changes only on the Security lead's verdict or a Guardrail approver's edit. |
| **Research pod → the open web** | A research question and its answer | A pod of its own for each parent session, holding no repo, no credential and none of the product's data. It is the one session the gateway lets reach a host no list names, and it is refused IP literals, local and cluster names, and the hub's domain. Each request is checked before it leaves, and logged under the pod's id. The pod is deleted once its parent stops pulling from it. |
| **The line → the git host** | Commits | afk's GitHub App is the only writer to main, fast-forward only. Its token is minted per call, for one repo. The lander refuses to land over a commit on the git host that afk's main lacks. Where an installation sets a branch of the line's own, the App writes only that branch. A release pull request, approved by a person with write access, then takes it into a protected main. |
| **The line → delivered environments** | Deliveries | Only by delivery, along a delivery chain: its steps in order, the evidence each step needs, and a Production approver where the Ops policy reserves the step. A session never reads an environment's data or Secrets. A tool that acts on a delivered environment is declared on a person's card and fixed to its steps and jobs, and every call is recorded. |
| **Releases → the installation** | afk's images and charts | Pulled, never pushed in. An installation promotes a release with its own Install now, which a Production approver approves, pinned by commit and image digest. A hub whose server is on OpenBao signs each image and the cell chart by digest, with a key that never leaves its OpenBao. Each image carries an SPDX SBOM and SLSA provenance under that signature. Where the installation's `release.json` carries the key, each cell's admission refuses an afk image that is named by tag alone or isn't signed by it. |

## Data flows

| What | Its path |
|---|---|
| **Code** | A session clones from the hub's git remote through the cell agent, and pushes its branch there under its own namespace. A Verify, a session of its own, reads the change against the product's accepted standards. Landing then rebases it and refuses a commit that adds a secret gitleaks finds. It runs the repo's checks in check pods in the cell, which hold no secrets. The lander fast-forwards main, with each commit made and signed by afk, and pushes it through the App to the git host, or to the line's own branch where one is set. |
| **Model calls** | The session pod → the gateway, which puts in the credential for the client's chosen provider, or signs a Bedrock request itself → the provider. The session holds only its own gateway token. |
| **Secrets** | OpenBao on the hub, each client's under a mount of its own → the cell's gateway, which puts them in for placeholders on the way out. A session never holds them. |
| **People's decisions** | The browser → the door → the board. Each answer, approval and policy acceptance is recorded with the person's id and the role they held, and the Audit page exports them. |
| **The record** | Every session event, tool call, gateway request, decision, landing and delivery goes to Postgres on the hub. Postgres serves TLS from the hub's internal CA and refuses a plain connection, and its storage is encrypted at rest. Secrets are redacted as events are stored, and again on every read. Where an installation sets one, the record is exported to its SIEM over OTLP, each client's to its own collector. Postgres is backed up continuously to object storage, and OpenBao is snapshotted. The record is kept whole unless an Admin sets a shorter retention. |
| **What leaves a cell** | To its hub, only the cell agent's calls, which carry the sessions' git traffic. Everything else passes the gateway, and is logged: model calls to the chosen provider, and requests to the hosts the products' allow-lists name. Research pods also reach the open web, and they hold no data. |
