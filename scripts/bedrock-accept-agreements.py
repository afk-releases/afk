#!/usr/bin/env python3
"""Accept the Bedrock agreement for every Claude model an AWS account hasn't agreed to.

Run it in AWS CloudShell, signed in to the account, once Actions > Upload file has put it
in the home directory:

    python3 bedrock-accept-agreements.py            # lists what it would accept
    python3 bedrock-accept-agreements.py --accept   # accepts them

An agreement accepts the model's licence and subscribes the account to it through AWS
Marketplace, in the account's name, so only someone who may agree to terms for the
account runs it with --accept. An agreement costs nothing until the model is called, and
one covers every Region the model is offered in.

It reads the Claude models Bedrock lists in each Region (by default CloudShell's and
us-east-1, since some are listed in only one), then each model's agreement once. For each
not yet AVAILABLE it reads the model's public offer and prints the URL of its legal terms.
With --accept it creates the agreement from that offer, then waits up to two minutes for
each to read AVAILABLE. Anthropic's first-time-use form comes first: where it doesn't read
as submitted, it says so, since the agreements fail without it.

It needs Python 3.9 or later and boto3, which CloudShell has. The role it runs as needs
bedrock:ListFoundationModels, GetFoundationModelAvailability, GetUseCaseForModelAccess,
ListFoundationModelAgreementOffers and CreateFoundationModelAgreement, and
aws-marketplace:Subscribe and ViewSubscriptions; AdministratorAccess has them all.
"""
import argparse
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

try:
    import boto3
    from botocore.auth import SigV4Auth
    from botocore.awsrequest import AWSRequest
except ImportError:
    sys.exit("This needs boto3, which CloudShell has. Elsewhere: pip3 install boto3")


class Reply:
    def __init__(self, status, raw, headers):
        self.status = status
        self.text = raw.decode("utf-8", "replace") if isinstance(raw, bytes) else str(raw)
        try:
            self.json = json.loads(self.text)
        except ValueError:
            self.json = None
        headers = headers or {}
        self.type = (headers.get("x-amzn-errortype") or "").split(":")[0]
        self.request_id = headers.get("x-amzn-requestid")

    @property
    def message(self):
        j = self.json if isinstance(self.json, dict) else {}
        return j.get("message") or j.get("Message") or self.text[:300]

    def why(self):
        return f"{self.status} {self.type or ''}: {self.message} (request {self.request_id})"


class Aws:
    def __init__(self):
        self.session = boto3.Session()
        if self.session.get_credentials() is None:
            sys.exit("No AWS credentials found. Run this in CloudShell, or after aws sso login.")

    def call(self, method, region, path, query=None, body=None):
        url = f"https://bedrock.{region}.amazonaws.com{path}" + ("?" + urllib.parse.urlencode(query) if query else "")
        for wait in (1, 2, 4, None):
            r = self._once(method, url, region, body)
            if r.status != 429 or wait is None:
                return r
            time.sleep(wait)

    def _once(self, method, url, region, body):
        data = json.dumps(body).encode() if body is not None else None
        req = AWSRequest(method=method, url=url, data=data, headers={"content-type": "application/json"} if data else {})
        SigV4Auth(self.session.get_credentials().get_frozen_credentials(), "bedrock", region).add_auth(req)
        prepared = req.prepare()
        r = urllib.request.Request(prepared.url, data=prepared.body, headers=dict(prepared.headers.items()), method=method)
        try:
            with urllib.request.urlopen(r, timeout=60) as res:
                return Reply(res.status, res.read(), res.headers)
        except urllib.error.HTTPError as e:
            return Reply(e.code, e.read(), e.headers)
        except (urllib.error.URLError, OSError) as e:
            return Reply(0, str(getattr(e, "reason", e)), {})


def q(model_id):
    return urllib.parse.quote(model_id, safe="")


def status_of(aws, region, model_id):
    r = aws.call("GET", region, f"/foundation-model-availability/{q(model_id)}")
    if r.status != 200:
        return "unread", r.why()
    a = r.json.get("agreementAvailability") or {}
    return a.get("status") or "?", a.get("errorMessage")


def table(rows):
    widths = [max(len(r[i]) for r in rows) for i in range(len(rows[0]))]
    return "\n".join("  ".join(c.ljust(w) for c, w in zip(r, widths)).rstrip() for r in rows)


def main():
    ap = argparse.ArgumentParser(description="Accept the Bedrock agreement for every Claude model this account hasn't agreed to.")
    here = os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION") or "us-east-1"
    ap.add_argument("--regions", default=",".join(dict.fromkeys([here, "us-east-1"])),
                    help=f"comma-separated Regions whose listed models to cover (default: {here} and us-east-1)")
    ap.add_argument("--models", help='comma-separated names to keep, as Bedrock lists them, e.g. "Opus 5.5,Sonnet 5"')
    ap.add_argument("--accept", action="store_true", help="accept the agreements, in the account's name")
    args = ap.parse_args()
    regions = [r.strip() for r in args.regions.split(",") if r.strip()]
    only = {n.strip().lower() for n in args.models.split(",")} if args.models else None

    aws = Aws()
    who = aws.session.client("sts", region_name=regions[0]).get_caller_identity()
    print(f"Account {who['Account']}, as {who['Arn']}, {datetime.now(timezone.utc).isoformat(timespec='seconds')}")
    uc = aws.call("GET", regions[0], "/use-case-for-model-access")
    submitted = uc.status == 200 and (uc.json or {}).get("formData")
    print("Anthropic's first-time-use form: " + ("submitted" if submitted else
          f"not read as submitted ({uc.status} {uc.type}). Submit it from the Bedrock console's Anthropic page, "
          "or in the organisation's management account, before accepting."))

    models = {}  # id -> {name, lifecycle, regions}
    for region in regions:
        r = aws.call("GET", region, "/foundation-models", {"byProvider": "Anthropic"})
        if r.status != 200:
            print(f"{region}: couldn't list models: {r.why()}")
            continue
        for s in r.json.get("modelSummaries", []):
            mid = s["modelId"]
            if not mid.startswith("anthropic.claude") or re.search(r":\d+k$", mid):
                continue
            name = re.sub(r"^Claude\s+", "", s.get("modelName") or mid)
            if only and name.lower() not in only:
                continue
            m = models.setdefault(mid, {"name": name, "lifecycle": (s.get("modelLifecycle") or {}).get("status") or "?", "regions": []})
            m["regions"].append(region)

    rows = [["Model", "Lifecycle", "Listed in", "Agreement", "Terms"]]
    todo = []
    for mid, m in models.items():
        region = m["regions"][0]
        m["status"], m["error"] = status_of(aws, region, mid)
        terms = ""
        if m["status"] not in ("AVAILABLE", "PENDING", "unread"):
            o = aws.call("GET", region, f"/list-foundation-model-agreement-offers/{q(mid)}", {"offerType": "PUBLIC"})
            offers = (o.json or {}).get("offers", []) if o.status == 200 else []
            if offers:
                m["offer"] = offers[0]
                terms = ((offers[0].get("termDetails") or {}).get("legalTerm") or {}).get("url") or "(no URL given)"
                todo.append(mid)
            else:
                terms = "no public offer" if o.status == 200 else f"offers unread: {o.why()}"
        rows.append([m["name"], m["lifecycle"], ",".join(m["regions"]), m["status"], terms])
    print(table(rows))

    if not todo:
        print("\nNothing to accept: every listed model's agreement reads AVAILABLE or PENDING, or has no offer.")
        return
    names = ", ".join(models[mid]["name"] for mid in todo)
    if not args.accept:
        print(f"\n{len(todo)} to accept: {names}.\nRun again with --accept to accept them in account {who['Account']}'s name.")
        return

    print(f"\nAccepting {len(todo)}: {names}")
    created = []
    for mid in todo:
        m = models[mid]
        r = aws.call("POST", m["regions"][0], "/create-foundation-model-agreement", body={"modelId": mid, "offerToken": m["offer"]["offerToken"]})
        if r.status in (200, 202):
            created.append(mid)
            print(f"  {m['name']}: created")
        else:
            print(f"  {m['name']}: refused, {r.why()}")
    if not created:
        return

    print("\nWaiting for each to read AVAILABLE (up to two minutes):")
    deadline = time.monotonic() + 120
    pending = list(created)
    while pending and time.monotonic() < deadline:
        time.sleep(10)
        for mid in list(pending):
            m = models[mid]
            m["status"], m["error"] = status_of(aws, m["regions"][0], mid)
            if m["status"] in ("AVAILABLE", "ERROR"):
                pending.remove(mid)
                print(f"  {m['name']}: {m['status']}" + (f", {m['error']}" if m["error"] else ""))
    for mid in pending:
        print(f"  {models[mid]['name']}: still {models[mid]['status']}; run again later to read it")
    print("An agreement takes a few minutes more to reach inference, so a call straight after can still be refused.")


if __name__ == "__main__":
    main()
