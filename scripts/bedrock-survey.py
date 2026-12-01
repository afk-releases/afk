#!/usr/bin/env python3
"""Which Claude models an AWS account can use on Amazon Bedrock.

Run it in AWS CloudShell, signed in to the account to survey, once Actions > Upload file
has put it in the home directory:

    python3 bedrock-survey.py                  # reads only
    python3 bedrock-survey.py --invoke         # reads, then one-token calls
    python3 bedrock-survey.py --regions eu-west-2,us-east-1 --models "Opus 5.5,Sonnet 5" --invoke

For each Region it reads, and changes nothing:
  - the Claude models Bedrock lists there, their lifecycle, and whether the Region
    serves each one on-demand on its own model ID;
  - the system inference profiles for them: global., and the geography's (eu., us., ...);
  - each model's agreement, from GetFoundationModelAvailability;
  - the account's tokens-per-minute quota for each model and endpoint kind. An account
    can be held back from a model it has agreed to, answering 403 "not available for
    this account", and that hold is reported to show as a quota applied at 0;
  - the account's data retention mode, which Fable 5 and 5.1 need at aws_review;
  - the Claude models the bedrock-mantle endpoint lists, with their status;
and, once for the account, whether Anthropic's first-time-use form reads as submitted.

With --invoke it also sends one request of one output token to each model on each
endpoint kind the Region offers it on, through three APIs: bedrock-runtime's
InvokeModel, bedrock-runtime's Messages API, and bedrock-mantle's Messages API. It calls
only a model whose agreement already reads AVAILABLE, since the first call to a model
without one accepts its licence in the account's name. A served call costs a fraction
of a cent and a refused one nothing.

It prints a table per Region and writes everything it read, with each call's request
ID, to bedrock-survey-<account>-<time>.json, which CloudShell's Actions > Download file
fetches. It needs Python 3.9 or later and boto3, which CloudShell has. The role it runs
as needs Bedrock's Get and List actions, servicequotas:List* and, for --invoke,
bedrock:InvokeModel and bedrock-mantle:CreateInference; AdministratorAccess has them all.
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
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

try:
    import boto3
    from botocore.auth import SigV4Auth
    from botocore.awsrequest import AWSRequest
    from botocore.config import Config
except ImportError:
    sys.exit("This needs boto3, which CloudShell has. Elsewhere: pip3 install boto3")

FAMILIES = ["mythos", "fable", "opus", "sonnet", "haiku"]
KINDS = ["global", "geo", "in-region"]
LEGEND = (
    "S served · G refused though agreed: \"not available for this account\" · "
    "A refused for its agreement or Marketplace subscription · R refused for the data retention mode · "
    "I refused by IAM: the role running this lacks the permission · T throttled · "
    "- not offered · . not called: no agreement · ? other, see the JSON"
)


def log(*parts):
    print(*parts, file=sys.stderr, flush=True)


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
        self.request_id = headers.get("x-amzn-requestid") or headers.get("x-amzn-request-id") or headers.get("x-request-id")

    @property
    def message(self):
        j = self.json if isinstance(self.json, dict) else {}
        err = j.get("error") if isinstance(j.get("error"), dict) else {}
        return j.get("message") or j.get("Message") or err.get("message") or self.text[:400]

    def record(self):
        out = {"status": self.status, "requestId": self.request_id}
        if self.status != 200:
            out["type"] = self.type or None
            out["message"] = self.message
        return out


class Aws:
    def __init__(self):
        self.session = boto3.Session()
        if self.session.get_credentials() is None:
            sys.exit("No AWS credentials found. Run this in CloudShell, or after aws sso login.")

    def call(self, method, url, service, region, body=None, headers=None):
        for wait in (1, 2, 4, None):
            r = self._once(method, url, service, region, body, headers)
            if r.status != 429 or wait is None:
                return r
            time.sleep(wait)

    def _once(self, method, url, service, region, body, headers):
        data = json.dumps(body).encode() if body is not None else None
        h = {}
        if data is not None:
            h["content-type"] = "application/json"
        h.update(headers or {})
        req = AWSRequest(method=method, url=url, data=data, headers=h)
        SigV4Auth(self.session.get_credentials().get_frozen_credentials(), service, region).add_auth(req)
        prepared = req.prepare()
        r = urllib.request.Request(prepared.url, data=prepared.body, headers=dict(prepared.headers.items()), method=method)
        try:
            with urllib.request.urlopen(r, timeout=60) as res:
                return Reply(res.status, res.read(), res.headers)
        except urllib.error.HTTPError as e:
            return Reply(e.code, e.read(), e.headers)
        except (urllib.error.URLError, OSError) as e:
            return Reply(0, str(getattr(e, "reason", e)), {})

    def control(self, region, path, query=None):
        url = f"https://bedrock.{region}.amazonaws.com{path}"
        if query:
            url += "?" + urllib.parse.urlencode(query)
        return self.call("GET", url, "bedrock", region)

    def client(self, name, region):
        # Service Quotas throttles a paged read hard, so wait and retry rather than lose it.
        return self.session.client(name, region_name=region, config=Config(retries={"mode": "adaptive", "max_attempts": 10}))


def q(model_id):
    return urllib.parse.quote(model_id, safe="")


def short_id(model_id):
    """The ID bedrock-mantle names a model by: no date, no version suffix."""
    return re.sub(r"(-\d{8})?(-v\d+(:\d+)?)?$", "", model_id)


def sort_key(model):
    m = re.match(r"anthropic\.claude-([a-z]+)-(\d+)(?:-(\d)(?!\d))?", model["id"])
    if m and m.group(1) in FAMILIES:
        return (FAMILIES.index(m.group(1)), -int(m.group(2)), -int(m.group(3) or 0), model["id"])
    return (len(FAMILIES), 0, 0, model["id"])


def name_key(name):
    """Fold a model's name, as Bedrock and Service Quotas write it, to compare the two."""
    n = name.lower().replace("anthropic", "").replace("claude", "")
    n = re.sub(r"\bv\d+\b", "", n)
    return re.sub(r"[^a-z0-9.]", "", n)


def human(n):
    if n is None:
        return "?"
    n = float(n)
    for div, unit in ((1e9, "G"), (1e6, "M"), (1e3, "k")):
        if n >= div:
            v = n / div
            return f"{v:.0f}{unit}" if v >= 10 or v == int(v) else f"{v:.1f}{unit}"
    return f"{n:.0f}"


def paginate_control(aws, region, path, query, key):
    items, token = [], None
    while True:
        qs = dict(query)
        if token:
            qs["nextToken"] = token
        r = aws.control(region, path, qs)
        if r.status != 200:
            return None, r
        items += r.json.get(key, [])
        token = r.json.get("nextToken")
        if not token:
            return items, r


def read_quotas(aws, region):
    """Bedrock's tokens-per-minute quotas for Claude, applied and default, by model name and kind.

    The applied values are what show, so AWS's defaults are only kept beside them where they read."""
    pages = {"ServiceCode": "bedrock", "PaginationConfig": {"PageSize": 100}}
    sq = aws.client("service-quotas", region)
    out, applied, defaults = {}, [], {}
    try:
        for page in sq.get_paginator("list_service_quotas").paginate(**pages):
            applied += page["Quotas"]
    except Exception as e:  # a role without servicequotas:List* still gets the rest
        return {"error": str(e)}, {}
    try:
        for page in sq.get_paginator("list_aws_default_service_quotas").paginate(**pages):
            for d in page["Quotas"]:
                defaults[d["QuotaCode"]] = d.get("Value")
    except Exception as e:
        out["defaultsError"] = str(e)
    raw, by_model = [], {}
    for a in applied:
        name = a["QuotaName"]
        m = re.match(r"(?i)(global cross-region|cross-region|on-demand) model inference tokens per minute for (anthropic claude .+)$", name)
        if not m:
            continue
        kind = {"global cross-region": "global", "cross-region": "geo", "on-demand": "in-region"}[m.group(1).lower()]
        entry = {"name": name, "code": a["QuotaCode"], "applied": a.get("Value"), "default": defaults.get(a["QuotaCode"])}
        raw.append(entry)
        if re.search(r"(?i)\b1m\b|context", m.group(2)):
            continue
        by_model.setdefault(name_key(m.group(2)), {})[kind] = entry
    out["claudeTokensPerMinute"] = raw
    return out, by_model


def read_region(aws, region, only):
    log(f"{region}: reading models, profiles, agreements and quotas")
    out = {"region": region, "models": []}
    fm = aws.control(region, "/foundation-models", {"byProvider": "Anthropic"})
    if fm.status != 200:
        out["error"] = {"read": "ListFoundationModels", **fm.record()}
        return out
    for s in fm.json.get("modelSummaries", []):
        mid = s["modelId"]
        if not mid.startswith("anthropic.claude") or re.search(r":\d+k$", mid):
            continue
        name = re.sub(r"^Claude\s+", "", s.get("modelName") or mid)
        if only and name.lower() not in only:
            continue
        out["models"].append({
            "id": mid,
            "name": name,
            "lifecycle": (s.get("modelLifecycle") or {}).get("status"),
            "inference": s.get("inferenceTypesSupported") or [],
            "profiles": {},
        })
    out["models"].sort(key=sort_key)

    profiles, ip = paginate_control(aws, region, "/inference-profiles", {"maxResults": "1000", "type": "SYSTEM_DEFINED"}, "inferenceProfileSummaries")
    if profiles is None:
        out["profilesError"] = ip.record()
        profiles = []
    by_id = {m["id"]: m for m in out["models"]}
    for p in profiles:
        pid = p["inferenceProfileId"]
        if ".anthropic." not in pid:
            continue
        prefix, base = pid.split(".", 1)
        routed = {arn.get("modelArn", "").split("/")[-1] for arn in p.get("models", [])} | {base}
        for target in routed & set(by_id):
            by_id[target]["profiles"][prefix] = pid

    def availability(m):
        r = aws.control(region, f"/foundation-model-availability/{q(m['id'])}")
        if r.status == 200:
            j = dict(r.json)
            j.pop("modelId", None)
            return j
        return {"error": r.record()}

    with ThreadPoolExecutor(8) as pool:
        for m, a in zip(out["models"], pool.map(availability, out["models"])):
            m["availability"] = a

    quotas, by_model = read_quotas(aws, region)
    out["quotas"] = quotas
    for m in out["models"]:
        m["quotas"] = by_model.get(name_key(m["name"]), {})

    dr = aws.control(region, "/data-retention")
    out["dataRetention"] = dr.json if dr.status == 200 else {"error": dr.record()}

    mantle = aws.call("GET", f"https://bedrock-mantle.{region}.api.aws/v1/models", "bedrock-mantle", region)
    if mantle.status == 200:
        listed = mantle.json.get("data", []) if isinstance(mantle.json, dict) else (mantle.json or [])
        out["mantle"] = [x for x in listed if "claude" in str(x.get("id", ""))]
    else:
        out["mantle"] = {"error": mantle.record()}
    return out


def agreed(model):
    return (model.get("availability", {}).get("agreementAvailability") or {}).get("status") == "AVAILABLE"


def classify(r, is_agreed):
    if r.status == 200:
        return "S"
    msg = str(r.message)
    if r.status == 0:
        return "?"
    if re.search(r"(?i)marketplace|subscri", msg):
        return "A"
    if re.search(r"(?i)not authorized to perform|explicit deny|no identity-based policy|no session policy", msg):
        return "I"
    if r.status == 403 and re.search(r"(?i)not available for this account|access to the model|don't have access|access is denied", msg):
        return "G" if is_agreed else "A"
    if re.search(r"(?i)retention", msg) and (r.status == 400 or r.type == "ValidationException"):
        return "R"
    if r.status == 429 or r.type == "ThrottlingException":
        return "T"
    if r.status == 404 or re.search(r"(?i)doesn't exist|does not exist|not found|isn't supported|is not supported|not supported|on-demand throughput|invalid model identifier|end of its life", msg + r.type):
        return "-"
    return "?"


def targets(model, mantle_ids):
    """(api, kind, id) for every endpoint the Region offers this model on."""
    geo = sorted(p for p in model["profiles"] if p != "global")
    ids = {"global": [model["profiles"]["global"]] if "global" in model["profiles"] else [],
           "geo": [model["profiles"][p] for p in geo],
           "in-region": [model["id"]] if "ON_DEMAND" in model["inference"] else []}
    out = []
    for api in ("invoke", "messages"):
        for kind in KINDS:
            out += [(api, kind, i) for i in ids[kind]]
    sid = short_id(model["id"])
    if sid in mantle_ids:
        out.append(("mantle", "in-region", sid))
    return out


def probe(aws, region, api, model_id):
    prompt = [{"role": "user", "content": "Hi"}]
    if api == "invoke":
        return aws.call("POST", f"https://bedrock-runtime.{region}.amazonaws.com/model/{q(model_id)}/invoke", "bedrock", region,
                        body={"anthropic_version": "bedrock-2023-05-31", "max_tokens": 1, "messages": prompt})
    host = f"bedrock-runtime.{region}.amazonaws.com" if api == "messages" else f"bedrock-mantle.{region}.api.aws"
    return aws.call("POST", f"https://{host}/anthropic/v1/messages", "bedrock" if api == "messages" else "bedrock-mantle", region,
                    body={"model": model_id, "max_tokens": 1, "messages": prompt}, headers={"anthropic-version": "2023-06-01"})


def invoke_region(aws, out):
    region = out["region"]
    mantle_ids = {x.get("id") for x in out["mantle"]} if isinstance(out["mantle"], list) else set()
    jobs = []
    for m in out["models"]:
        m["calls"] = []
        if agreed(m):
            jobs += [(m, api, kind, mid) for api, kind, mid in targets(m, mantle_ids)]
    log(f"{region}: {len(jobs)} one-token calls")

    def run(job):
        m, api, kind, mid = job
        r = probe(aws, region, api, mid)
        return {"api": api, "kind": kind, "id": mid, "at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                "outcome": classify(r, True), **r.record()}

    with ThreadPoolExecutor(4) as pool:
        for (m, *_), result in zip(jobs, pool.map(run, jobs)):
            m["calls"].append(result)


def cell(model, api, kind, mantle_ids):
    calls = [c for c in model.get("calls", []) if c["api"] == api and c["kind"] == kind]
    if calls:
        return "/".join(dict.fromkeys(c["outcome"] for c in calls))
    offered = any(a == api and k == kind for a, k, _ in targets(model, mantle_ids))
    return "." if offered and not agreed(model) else "-"


def quota_cell(model, kind):
    e = model["quotas"].get(kind)
    if not e:
        return "-"
    v = e.get("applied")
    if v is not None and float(v) == 0:
        return "0!"
    return human(v)


def table(rows):
    widths = [max(len(r[i]) for r in rows) for i in range(len(rows[0]))]
    return "\n".join("  ".join(c.ljust(w) for c, w in zip(r, widths)).rstrip() for r in rows)


def render(out, invoked):
    region = out["region"]
    lines = []
    if "error" in out:
        e = out["error"]
        return f"\n{region}: couldn't list models ({e.get('status')} {e.get('type') or ''}: {e.get('message')})"
    dr = out.get("dataRetention", {})
    if "error" in dr:
        mode = "not set" if dr["error"].get("status") == 404 else f"unread ({dr['error'].get('status')} {dr['error'].get('type') or ''})"
    else:
        mode = dr.get("mode") or "?"
    mantle = out.get("mantle")
    mantle_note = ((f"Mantle lists {len(mantle)} Claude model{'s' if len(mantle) != 1 else ''}" if mantle else "Mantle lists no Claude model")
                   if isinstance(mantle, list)
                   else f"Mantle unread ({mantle['error'].get('status')} {mantle['error'].get('message', '')[:60]})")
    lines.append(f"\n== {region} · data retention mode: {mode} · {mantle_note}")
    if not out["models"]:
        lines.append("Bedrock lists no Claude model here.")
        return "\n".join(lines)

    head1 = ["", "", "", "TPM quota", "", ""]
    head2 = ["Model", "Lifecycle", "Agreement", "global", "geo", "region"]
    if invoked:
        head1 += ["InvokeModel", "", "", "Messages", "", "", "Mantle"]
        head2 += ["global", "geo", "region", "global", "geo", "region", "region"]
    rows = [head1, head2]
    mantle_status = {x.get("id"): x for x in mantle} if isinstance(mantle, list) else {}
    for m in out["models"]:
        a = m.get("availability", {})
        agreement = (a.get("agreementAvailability") or {}).get("status") or ("unread" if "error" in a else "?")
        row = [m["name"], (m["lifecycle"] or "?"), agreement] + [quota_cell(m, k) for k in KINDS]
        if invoked:
            row += [cell(m, api, k, set(mantle_status)) for api in ("invoke", "messages") for k in KINDS]
            row.append(cell(m, "mantle", "in-region", set(mantle_status)))
        rows.append(row)
    lines.append(table(rows))

    def names(pred):
        return ", ".join(m["name"] for m in out["models"] if pred(m)) or "none"

    def outcomes(m):
        return {c["outcome"] for c in m.get("calls", [])}

    if invoked:
        served = names(lambda m: "S" in outcomes(m))
        held = names(lambda m: "G" in outcomes(m) and "S" not in outcomes(m))
        retention = names(lambda m: "R" in outcomes(m))
        lines.append("Served: " + served)
        lines.append("Refused though agreed: " + held)
        if retention != "none":
            lines.append("Refused for the data retention mode: " + retention)
    lines.append("Quota applied at 0: " + names(lambda m: any(quota_cell(m, k) == "0!" for k in KINDS)))
    lines.append(("No agreement yet, so not called: " if invoked else "No agreement yet: ") + names(lambda m: not agreed(m)))
    fable = [m["name"] for m in out["models"] if m["name"].lower().startswith("fable")]
    if fable and mode not in ("aws_review", "provider_data_share"):
        verb = "serves" if len(fable) == 1 else "serve"
        lines.append(f"{' and '.join(fable)} {verb} only at data retention mode aws_review, and it reads {mode} here.")
    unavailable = [f"{x.get('id')} ({x.get('status_reason') or x.get('status')})" for x in mantle_status.values() if x.get("status") not in (None, "available")]
    if unavailable:
        lines.append("Mantle lists as unavailable: " + "; ".join(unavailable))
    if "error" in out.get("quotas", {}):
        lines.append(f"Quotas unread: {out['quotas']['error'][:120]}")
    return "\n".join(lines)


def main():
    ap = argparse.ArgumentParser(description="Which Claude models this AWS account can use on Amazon Bedrock.")
    here = os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION") or "us-east-1"
    ap.add_argument("--regions", default=",".join(dict.fromkeys([here, "us-east-1"])),
                    help=f"comma-separated Regions (default: {here} and us-east-1)")
    ap.add_argument("--models", help='comma-separated names to keep, as Bedrock lists them, e.g. "Opus 5.5,Sonnet 5"')
    ap.add_argument("--invoke", action="store_true", help="also send one request of one output token per model and endpoint, on agreed models only")
    ap.add_argument("--out", help="where to write the JSON (default: bedrock-survey-<account>-<time>.json)")
    args = ap.parse_args()
    regions = [r.strip() for r in args.regions.split(",") if r.strip()]
    only = {n.strip().lower() for n in args.models.split(",")} if args.models else None

    aws = Aws()
    started = datetime.now(timezone.utc)
    who = aws.client("sts", regions[0]).get_caller_identity()
    record = {"tool": "bedrock-survey", "started": started.isoformat(timespec="seconds"), "account": who["Account"],
              "caller": who["Arn"], "invoke": args.invoke, "regions": []}

    uc = aws.control(regions[0], "/use-case-for-model-access")
    record["anthropicUseCase"] = ({"submitted": True} if uc.status == 200 and (uc.json or {}).get("formData")
                                  else {"submitted": False, **uc.record()})

    for region in regions:
        out = read_region(aws, region, only)
        if args.invoke and "error" not in out:
            invoke_region(aws, out)
        record["regions"].append(out)
    record["finished"] = datetime.now(timezone.utc).isoformat(timespec="seconds")

    path = args.out or f"bedrock-survey-{who['Account']}-{started.strftime('%Y%m%dT%H%M%SZ')}.json"
    with open(path, "w") as f:
        json.dump(record, f, indent=1)

    print(f"Account {who['Account']}, as {who['Arn']}, {record['started']}")
    u = record["anthropicUseCase"]
    print("Anthropic's first-time-use form: " + ("submitted" if u["submitted"] else
          f"not read as submitted ({u.get('status')} {u.get('type') or ''}). One submitted in the organisation's management account covers its member accounts."))
    for out in record["regions"]:
        print(render(out, args.invoke))
    print(f"\n{LEGEND}" if args.invoke else "\nQuota: tokens per minute applied to this account; 0! is applied at 0. Run with --invoke to call the agreed models.")
    print("An agreement takes a few minutes to reach inference: run again before reading a refusal straight after accepting one.")
    print(f"Everything read, with request IDs: {path}")


if __name__ == "__main__":
    main()
