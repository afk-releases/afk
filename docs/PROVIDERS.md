# Model providers

afk's sessions are Claude Code, or kiro-cli on a Kiro seat, run as
published. Which model they reach, and which CLI runs it, is a **model
account**: each client runs on one, chosen in its Settings, and each account
names its provider. Nothing afk ships relies on a feature only some
providers give, so a client can move between them.

| Provider | Credential | Billed |
| --- | --- | --- |
| **Claude subscription** | A token from `claude setup-token` | A Claude plan's usage windows |
| **Anthropic API** | An API key | Per token, to the Anthropic Console workspace |
| **Amazon Bedrock** | IAM keys, a Bedrock API key, keyless (afk's own identity tokens, trusted by an IAM role), or IAM Roles Anywhere (a certificate from the installation's own CA) | Per token, to the AWS account |
| **Microsoft Foundry** | The Foundry resource's key | Per token, to the Azure subscription |
| **Google Cloud Agent Platform** | Keyless (Workload Identity Federation), or a service-account key | Per token, to the Google Cloud project |
| **Kiro** | A Kiro seat's API key, or a sign-in by the person who holds the seat | Kiro credits, to the Kiro organisation |

Accounts are added in **Settings › Model accounts**. **Check** on an account
signs in and spends one short turn, and on a cloud provider asks the cloud
which of afk's models it serves. Settings offers a subscription, an Anthropic
API key, Amazon Bedrock, Microsoft Foundry and a Kiro seat today. Agent
Platform is written but not yet offered: it is offered once afk's models
have been proved on it.

## A subscription is its holder's alone

**A Claude subscription account belongs to one person, and only that
person's sessions use it.** A team's or a client's work, and any commercial
use, goes through an API key, a cloud provider, or a Team or Enterprise plan.

The rule follows Anthropic's terms for Claude Code, whose legal page says that
"developers may not collect, store, or intermediate Claude.ai credentials or
session tokens". A subscription stays available for one person's own work
on an installation. It is not a way to serve other people.

**A Kiro seat is held to its holder the same way,** because a seat is one
person's: whoever adds it by key holds it, and whoever signs in for it is its
holder. Every rule below that names a subscription holds for a Kiro account
too, bar the line beside the subscription in Add account.

afk enforces it:

- **A subscription names its holder,** a person. On a hub, whoever adds it
  holds it; the holder or an Admin at All clients can change that. Paid
  accounts have no holder.
- **A session runs on a subscription only if its work is the holder's,** or
  the work is unowned and the holder is the only person with a role at its
  scope. This is checked before every spawn, wake and revive.
- **Anyone else's work goes to another account in its pool,** and waits,
  with the reason "needs an account its owner may use", only where no account
  in its pool serves its owner: until the pool holds one that does, or the
  work is given to the holder. A running session whose owner changes finishes its
  turn and then waits the same way.
- **The pickers say so.** Choosing a subscription for a client where other
  people work warns that their work will wait, and the Add account dialog says
  beside the option: "Your own subscription, for your own sessions only. A
  team's or a client's work needs an API key, a cloud provider or a Team or
  Enterprise plan."

## Bedrock through IAM Roles Anywhere

For an installation outside AWS whose organisation forbids long-lived keys.
No AWS key is stored anywhere:

- **The installation's CA** lives in its OpenBao, on the PKI mount
  `pki-gateway/` that `deploy/hub/openbao/cells.py` makes. Its key was
  generated there and never leaves it. Its certificate is public: Add
  account's *Download* gives it.
- **Each cell's gateway** is issued a certificate from that CA for a day,
  renewed hours before it lapses, whose subject is
  `cell:<cell id> account:<account id>`. Only afk's server can have one
  issued, and only for the cell it names. The cell's agent trades it with
  Roles Anywhere for an hour's credentials, and trades again with a third of
  the hour left. It sends the host's name (SNI) and checks the server's
  certificate and name. It writes the hour to Secret `afk-gateway-sessions`,
  which only the gateway's pod mounts, read-only, and the gateway signs each
  Bedrock call with it. A session's pod holds nothing.
- **Behind an installation's proxy** (*Behind a company's proxy* in
  `INSTALL-local.md`), the trade goes out through the proxy, as a CONNECT
  with no sign-in, and trusts the system's roots plus the proxy's CA, since
  a proxy that inspects TLS presents certificates of its own. Hosts its
  no-proxy list names go direct, trusting the system's roots alone. A cell inside a Do's own environment trades
  through its outer gateway, with the environment's token. So the proxy must
  let through `rolesanywhere.<region>.amazonaws.com:443` as well as Bedrock's
  runtime host, in the trust anchor's Region. A proxy that inspects TLS sees
  the hour's credentials as they pass, as it sees every call it inspects.
- **Check** trades a certificate of afk's server's own,
  `cell:hub account:<account id>`, the same way. It says which of the trust
  anchor, the profile or the role refused, and lists every subject the role
  must trust.

A Roles Anywhere account serves only sessions in a cell, as every real
account does.

### The account administrator's act

In the AWS account whose Bedrock the sessions use, in the account's Region:

1. a **trust anchor** naming this installation's CA certificate;
2. a **role** that trusts Roles Anywhere for that trust anchor and for the
   subjects Check lists alone: `cell:hub account:<id>`, and
   `cell:<cell id> account:<id>` for each cell whose clients use the
   account. It allows Bedrock's invoke and Check's reads, and nothing else;
3. a **profile** naming the role.

Then paste the three ARNs into Add account, with the Region, and Check it.
Once a client in another cell uses the account, Check lists that cell's
subject too: add it to the role's trust.

As Terraform (AWS provider 5.x or later):

```hcl
variable "installation_ca_pem" {
  description = "This installation's CA certificate: Add account › IAM Roles Anywhere › Download"
  type        = string
}

variable "account_id" {
  description = "The afk account's id, as Check names it in its subjects"
  type        = string
}

variable "cells" {
  description = "The ids of the cells whose clients use the account, as Check's subjects name them"
  type        = list(string)
  default     = []
}

locals {
  subjects = concat(
    ["cell:hub account:${var.account_id}"],
    [for cell in var.cells : "cell:${cell} account:${var.account_id}"],
  )
}

data "aws_caller_identity" "this" {}

resource "aws_rolesanywhere_trust_anchor" "afk" {
  name    = "afk-installation"
  enabled = true
  source {
    source_type = "CERTIFICATE_BUNDLE"
    source_data {
      x509_certificate_data = var.installation_ca_pem
    }
  }
}

resource "aws_iam_role" "afk_bedrock" {
  name                 = "afk-bedrock"
  max_session_duration = 3600
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "rolesanywhere.amazonaws.com" }
      Action    = ["sts:AssumeRole", "sts:TagSession", "sts:SetSourceIdentity"]
      Condition = {
        ArnEquals    = { "aws:SourceArn" = aws_rolesanywhere_trust_anchor.afk.arn }
        StringEquals = { "aws:PrincipalTag/x509Subject/CN" = local.subjects }
      }
    }]
  })
}

resource "aws_iam_role_policy" "afk_bedrock" {
  name = "bedrock-invoke-and-check"
  role = aws_iam_role.afk_bedrock.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "Invoke"
        Effect = "Allow"
        Action = ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"]
        Resource = [
          "arn:aws:bedrock:*::foundation-model/anthropic.*",
          "arn:aws:bedrock:*:${data.aws_caller_identity.this.account_id}:inference-profile/*",
        ]
      },
      {
        Sid      = "CheckReads"
        Effect   = "Allow"
        Action   = ["bedrock:GetFoundationModelAvailability", "bedrock:GetInferenceProfile", "bedrock:ListFoundationModels"]
        Resource = "*"
      },
    ]
  })
}

resource "aws_rolesanywhere_profile" "afk" {
  name             = "afk-bedrock"
  enabled          = true
  role_arns        = [aws_iam_role.afk_bedrock.arn]
  duration_seconds = 3600
}

output "trust_anchor_arn" { value = aws_rolesanywhere_trust_anchor.afk.arn }
output "profile_arn" { value = aws_rolesanywhere_profile.afk.arn }
output "role_arn" { value = aws_iam_role.afk_bedrock.arn }
```

In the console:

1. **IAM › Roles Anywhere › Create a trust anchor.** Name it `afk-installation`,
   pick *External certificate bundle*, and paste the certificate from Add
   account's *Download*.
2. **IAM › Roles › Create role › Custom trust policy.** Paste the trust policy
   from the Terraform above, with the trust anchor's ARN and the subjects Check
   lists in place of the variables. Add the inline policy
   `bedrock-invoke-and-check` above, and set the maximum session to one hour.
3. **IAM › Roles Anywhere › Create a profile.** Name it `afk-bedrock`, pick the
   role, and set the session to one hour.
4. Paste the trust anchor's, the profile's and the role's ARNs into Add
   account with the Region, add the account, and Check it.

To stop every call at once, disable the trust anchor: the gateway's
credentials lapse within the hour.

## More

What each provider gives a session, how each credential reaches the CLI, and
what was measured on each, is [Providers](store/architecture/providers.md),
exported from afk's store. How accounts, holders and owners are modelled is
the [Entity model](store/architecture/entity-model.md).
