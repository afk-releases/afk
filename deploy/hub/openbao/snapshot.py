"""
A hub's OpenBao, snapshotted nightly to the AFK's backup store (AFK-810), run
by the CronJob in snapshot.yaml as the service account openbao/openbao.

Signs in to OpenBao through Kubernetes auth (role `snapshot`), saves a raft
snapshot, and uploads it to `<PREFIX><UTC stamp>.snap` in the container
through workload identity: the federated token the webhook projects is
exchanged for a storage token, so no SAS or key exists. A snapshot is
encrypted by OpenBao's barrier, so it needs the seal (the AFK's Key Vault) or
the recovery keys to be read.

Then it prunes this prefix's snapshots older than 30 days. A blob is deleted
only when its whole name matches SNAPSHOT_NAME, so nothing outside the prefix
can be: not the M5's `openbao/`, nor any afk-pg's backups.

On EKS (AFK-2143, snapshot-aws.yaml) AFK_SNAPSHOT_BUCKET names an S3 bucket
instead, reached as the IAM role the bootstrap made for openbao/openbao
through EKS Pod Identity (AFK-2146): EKS gives the pod a token for its node's
Pod Identity agent, which answers with the role's short-lived keys, and each
request is signed with them (SigV4, below), so again no key is kept. Its
trust names no cluster's OIDC issuer, so a cluster made again needs no
person to re-apply the bootstrap. Where a pod has IRSA's token instead, its
web identity is exchanged with STS as before. The same name, upload and
prune, as objects.
"""
import base64
import datetime as dt
import hashlib
import hmac
import json
import os
import re
import ssl
import sys
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

ADDR = os.environ.get("BAO_ADDR", "https://openbao.openbao.svc.cluster.local:8200")
# The hub's internal CA (AFK-1063), which OpenBao's certificate is signed by.
TLS = ssl.create_default_context(cafile=os.environ["BAO_CACERT"]) if os.environ.get("BAO_CACERT") else None
ROLE = os.environ.get("BAO_ROLE", "snapshot")
BUCKET = os.environ.get("AFK_SNAPSHOT_BUCKET", "")
ACCOUNT = "" if BUCKET else os.environ["AFK_SNAPSHOT_ACCOUNT"]
CONTAINER = "" if BUCKET else os.environ["AFK_SNAPSHOT_CONTAINER"]
REGION = os.environ.get("AFK_SNAPSHOT_REGION") or os.environ.get("AWS_REGION", "")
PREFIX = os.environ["AFK_SNAPSHOT_PREFIX"]  # e.g. openbao-devsquad-hub/
SNAPSHOT_NAME = re.compile(r"^" + re.escape(PREFIX) + r"(\d{8}T\d{6}Z)\.snap$")
KEEP_DAYS = 30


def bao(method, path, token=None, body=None, raw=False):
    req = urllib.request.Request(
        f"{ADDR}/v1/{path}", method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"X-Vault-Token": token} if token else {},
    )
    try:
        with urllib.request.urlopen(req, timeout=120, context=TLS) as res:
            data = res.read()
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"{method} {path}: HTTP {e.code} {e.read().decode(errors='replace')[:200]}") from None
    return data if raw else json.loads(data or b"{}")


def storage_token():
    """The workload identity's storage token, from the token the webhook projects."""
    form = urllib.parse.urlencode({
        "client_id": os.environ["AZURE_CLIENT_ID"],
        "scope": "https://storage.azure.com/.default",
        "grant_type": "client_credentials",
        "client_assertion_type": "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        "client_assertion": open(os.environ["AZURE_FEDERATED_TOKEN_FILE"]).read().strip(),
    }).encode()
    url = f"{os.environ['AZURE_AUTHORITY_HOST'].rstrip('/')}/{os.environ['AZURE_TENANT_ID']}/oauth2/v2.0/token"
    with urllib.request.urlopen(urllib.request.Request(url, data=form, method="POST"), timeout=60) as res:
        return json.loads(res.read())["access_token"]


def azure(token, method, name="", query="", data=None, headers=None):
    path = f"/{CONTAINER}/{urllib.parse.quote(name)}" if name else f"/{CONTAINER}"
    url = f"https://{ACCOUNT}.blob.core.windows.net{path}{'?' + query if query else ''}"
    h = {"Authorization": f"Bearer {token}", "x-ms-version": "2023-11-03", **(headers or {})}
    with urllib.request.urlopen(urllib.request.Request(url, method=method, data=data, headers=h), timeout=300) as res:
        return res.read()


def sigv4(method, url, region, service, creds, headers, payload_hash, now):
    """AWS Signature Version 4: the Authorization header for a request, its
    other headers given (host and x-amz-* among them)."""
    parts = urllib.parse.urlsplit(url)
    stamp, day = now.strftime("%Y%m%dT%H%M%SZ"), now.strftime("%Y%m%d")
    signed = {k.lower(): " ".join(str(v).split()) for k, v in headers.items()}
    names = ";".join(sorted(signed))
    query = "&".join(
        f"{urllib.parse.quote(k, safe='-_.~')}={urllib.parse.quote(v, safe='-_.~')}"
        for k, v in sorted(urllib.parse.parse_qsl(parts.query, keep_blank_values=True))
    )
    request = "\n".join([
        method, parts.path or "/", query,
        "".join(f"{k}:{signed[k]}\n" for k in sorted(signed)), names, payload_hash,
    ])
    scope = f"{day}/{region}/{service}/aws4_request"
    to_sign = "\n".join(["AWS4-HMAC-SHA256", stamp, scope, hashlib.sha256(request.encode()).hexdigest()])
    key = ("AWS4" + creds["secret"]).encode()
    for part in (day, region, service, "aws4_request"):
        key = hmac.new(key, part.encode(), hashlib.sha256).digest()
    signature = hmac.new(key, to_sign.encode(), hashlib.sha256).hexdigest()
    return f"AWS4-HMAC-SHA256 Credential={creds['key']}/{scope}, SignedHeaders={names}, Signature={signature}"


# EKS's Pod Identity agent, on the node's link-local addresses (IPv4 and IPv6):
# the token goes to it alone, or to an https endpoint, never in clear elsewhere.
POD_IDENTITY_HOSTS = {"169.254.170.23", "fd00:ec2::23"}


def aws_credentials():
    """The role's keys: from EKS Pod Identity's agent where EKS gave the pod
    its environment, or else from IRSA's token through STS."""
    if os.environ.get("AWS_CONTAINER_CREDENTIALS_FULL_URI"):
        return pod_identity_credentials()
    query = urllib.parse.urlencode({
        "Action": "AssumeRoleWithWebIdentity", "Version": "2011-06-15",
        "RoleArn": os.environ["AWS_ROLE_ARN"], "RoleSessionName": "openbao-snapshot",
        "WebIdentityToken": open(os.environ["AWS_WEB_IDENTITY_TOKEN_FILE"]).read().strip(),
    })
    with urllib.request.urlopen(f"https://sts.{REGION}.amazonaws.com/?{query}", timeout=60) as res:
        doc = ET.fromstring(res.read())
    ns = {"sts": "https://sts.amazonaws.com/doc/2011-06-15/"}
    c = doc.find(".//sts:Credentials", ns)
    return {
        "key": c.find("sts:AccessKeyId", ns).text,
        "secret": c.find("sts:SecretAccessKey", ns).text,
        "token": c.find("sts:SessionToken", ns).text,
    }


def pod_identity_credentials():
    """The keys Pod Identity's agent gives for the token EKS projects. The
    token is read each time, since the kubelet rotates the file."""
    uri = os.environ["AWS_CONTAINER_CREDENTIALS_FULL_URI"]
    parts = urllib.parse.urlsplit(uri)
    if not (parts.scheme == "https" or (parts.scheme == "http" and parts.hostname in POD_IDENTITY_HOSTS)):
        raise RuntimeError(f"AWS_CONTAINER_CREDENTIALS_FULL_URI is {uri}: not Pod Identity's agent, so no token goes to it")
    path = os.environ.get("AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE")
    if not path:
        raise RuntimeError("AWS_CONTAINER_CREDENTIALS_FULL_URI is set, but no AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE")
    with open(path) as f:
        token = f.read().strip()
    req = urllib.request.Request(uri, headers={"Authorization": token})
    try:
        with urllib.request.urlopen(req, timeout=60) as res:
            c = json.loads(res.read())
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"Pod Identity's agent: HTTP {e.code} {e.read().decode(errors='replace')[:200]}") from None
    return {"key": c["AccessKeyId"], "secret": c["SecretAccessKey"], "token": c["Token"]}


def s3(creds, method, name="", query="", data=None, headers=None):
    host = f"{BUCKET}.s3.{REGION}.amazonaws.com"
    url = f"https://{host}/{urllib.parse.quote(name)}{'?' + query if query else ''}"
    body = data or b""
    payload_hash = hashlib.sha256(body).hexdigest()
    now = dt.datetime.now(dt.timezone.utc)
    h = {
        "host": host, "x-amz-date": now.strftime("%Y%m%dT%H%M%SZ"),
        "x-amz-content-sha256": payload_hash, "x-amz-security-token": creds["token"], **(headers or {}),
    }
    h["Authorization"] = sigv4(method, url, REGION, "s3", creds, h, payload_hash, now)
    req = urllib.request.Request(url, method=method, data=data, headers={k: v for k, v in h.items() if k != "host"})
    with urllib.request.urlopen(req, timeout=300) as res:
        return res.read()


def s3_names(creds):
    """Every object name under the prefix, a page at a time."""
    names, token = [], None
    ns = {"s3": "http://s3.amazonaws.com/doc/2006-03-01/"}
    while True:
        q = {"list-type": "2", "prefix": PREFIX, **({"continuation-token": token} if token else {})}
        page = ET.fromstring(s3(creds, "GET", query=urllib.parse.urlencode(sorted(q.items()), quote_via=urllib.parse.quote)))
        names += [el.text for el in page.iterfind("s3:Contents/s3:Key", ns)]
        token = page.findtext("s3:NextContinuationToken", namespaces=ns)
        if not token:
            return names


def prune(names, now, delete):
    cutoff = now - dt.timedelta(days=KEEP_DAYS)
    for name in names:
        m = SNAPSHOT_NAME.match(name or "")
        if not m:
            continue
        taken = dt.datetime.strptime(m.group(1), "%Y%m%dT%H%M%SZ").replace(tzinfo=dt.timezone.utc)
        if taken < cutoff:
            delete(name)
            print(f"✓ pruned {name}")


def main():
    jwt = open("/var/run/secrets/openbao/token").read()
    token = bao("POST", "auth/kubernetes/login", body={"role": ROLE, "jwt": jwt})["auth"]["client_token"]
    try:
        snap = bao("GET", "sys/storage/raft/snapshot", token, raw=True)
    finally:
        bao("POST", "auth/token/revoke-self", token)

    now = dt.datetime.now(dt.timezone.utc)
    name = f"{PREFIX}{now:%Y%m%dT%H%M%SZ}.snap"
    assert SNAPSHOT_NAME.match(name)

    if BUCKET:
        creds = aws_credentials()
        # A checksum, which a bucket under Object Lock requires of every put.
        checksum = base64.b64encode(hashlib.sha256(snap).digest()).decode()
        s3(creds, "PUT", name, data=snap, headers={"x-amz-checksum-sha256": checksum, "content-type": "application/octet-stream"})
        print(f"✓ uploaded {name} ({len(snap)} bytes) to s3://{BUCKET}")
        prune(s3_names(creds), now, lambda n: s3(creds, "DELETE", n))
        return

    blob = storage_token()
    azure(blob, "PUT", name, data=snap, headers={"x-ms-blob-type": "BlockBlob", "Content-Type": "application/octet-stream"})
    print(f"✓ uploaded {name} ({len(snap)} bytes) to {ACCOUNT}/{CONTAINER}")

    listing = azure(blob, "GET", query=f"restype=container&comp=list&prefix={urllib.parse.quote(PREFIX)}")
    prune([el.text for el in ET.fromstring(listing).iter("Name")], now, lambda n: azure(blob, "DELETE", n))

if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # noqa: BLE001
        print(f"✗ snapshot failed: {e}", file=sys.stderr)
        sys.exit(1)
