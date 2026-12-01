"""
One backup identity's reach (AFK-1984, AFK-4438), run in a pod as that
identity's service account by deploy/hub/backup-reach.sh. Standard library
only.

Every request names a blob or container that doesn't exist, so nothing is
read, written or deleted whatever the answer. A request the condition allows
answers 404 (a read, a delete) or 200 (a list); one it refuses answers 403.
It prints one `CHECK <what> <status> <expected>` line per request, never a
body.

  FOLDER   the folder the identity is confined to, as the bootstrap names it
  OUTSIDE  a folder outside it
  BATCH    1 for an identity that writes: a Blob Batch delete inside and
           outside, as barman-cloud's retention deletes are sent, and a
           Delete Container, which its role doesn't hold

Whether the account takes a shared key is backup-reach.sh's to read: Azure
answers a made-up key's signature AuthenticationFailed before it looks at
allowSharedKeyAccess, so no request this pod can sign tells on from off.
"""
import email.utils
import json
import os
import secrets
import urllib.error
import urllib.parse
import urllib.request
import uuid

ACCOUNT, CONTAINER = os.environ["ACCOUNT"], os.environ["CONTAINER"]
FOLDER, OUTSIDE = os.environ["FOLDER"], os.environ["OUTSIDE"]
# BLOB_BASE stands a store in for the account, for probe.py's test.
BASE = os.environ.get("BLOB_BASE") or f"https://{ACCOUNT}.blob.core.windows.net/{CONTAINER}"
ACCOUNT_BASE = BASE.rsplit("/", 1)[0]
VERSION = "2023-11-03"


def token():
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


TOKEN = token()


def call(method, url, data=None, headers=None):
    h = {"Authorization": f"Bearer {TOKEN}", "x-ms-version": VERSION, **(headers or {})}
    try:
        with urllib.request.urlopen(urllib.request.Request(url, method=method, data=data, headers=h), timeout=60) as res:
            return res.status, res.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def coded(method, url, headers):
    """The status and x-ms-error-code of a request sent with exactly these
    headers, no token added."""
    try:
        with urllib.request.urlopen(urllib.request.Request(url, method=method, headers=headers), timeout=60) as res:
            return res.status, res.headers.get("x-ms-error-code")
    except urllib.error.HTTPError as e:
        return e.code, e.headers.get("x-ms-error-code")


def blob(name):
    return f"{BASE}/{urllib.parse.quote(name)}"


def listing(prefix):
    q = "restype=container&comp=list&maxresults=1" + (f"&prefix={urllib.parse.quote(prefix)}" if prefix is not None else "")
    return call("GET", f"{BASE}?{q}")[0]


def batch_delete(name):
    """A Blob Batch of one Delete Blob, as the storage SDK's delete_blobs sends
    it: the outer status, the sub-request's, and the sub-request's
    x-ms-error-code where it has one. A part carries x-ms-date and a request
    id, and no x-ms-version, which Blob Batch refuses on a part."""
    boundary = f"batch_{secrets.token_hex(8)}"
    sub = "\r\n".join([
        f"--{boundary}",
        "Content-Type: application/http",
        "Content-Transfer-Encoding: binary",
        "Content-ID: 0",
        "",
        f"DELETE /{CONTAINER}/{urllib.parse.quote(name)} HTTP/1.1",
        f"x-ms-date: {email.utils.formatdate(usegmt=True)}",
        f"x-ms-client-request-id: {uuid.uuid4()}",
        f"Authorization: Bearer {TOKEN}",
        "Content-Length: 0",
        "",
        "",
        f"--{boundary}--",
        "",
    ]).encode()
    status, body = call("POST", f"{BASE}?restype=container&comp=batch", data=sub,
                        headers={"Content-Type": f"multipart/mixed; boundary={boundary}"})
    inner, code = None, None
    for line in body.decode(errors="replace").splitlines():
        if inner is None and line.startswith("HTTP/1.1 "):
            inner = int(line.split()[1])
        elif inner is not None and line.lower().startswith("x-ms-error-code:"):
            code = line.split(":", 1)[1].strip()
            break
        elif inner is not None and not line.strip():
            break
    return status, inner, code


def delete_container(name):
    return coded("DELETE", f"{ACCOUNT_BASE}/{name}?restype=container",
                 {"Authorization": f"Bearer {TOKEN}", "x-ms-version": VERSION,
                  "x-ms-date": email.utils.formatdate(usegmt=True)})


def check(what, got, expected):
    print(f"CHECK {what} {got} {expected}", flush=True)


tag = secrets.token_hex(6)
inside, outside = f"{FOLDER}afk-reach-probe-{tag}", f"{OUTSIDE}afk-reach-probe-{tag}"
check("read-inside", call("GET", blob(inside))[0], 404)
check("read-outside", call("GET", blob(outside))[0], 403)
check("list-inside", listing(inside), 200)
check("list-outside", listing(outside), 403)
check("list-root", listing(None), 403)
if os.environ.get("BATCH") == "1":
    # A part answered otherwise than expected names its error code beside its
    # status (a code, never a body), so a refusal names itself.
    for what, name, expected in (("batch-inside", inside, "202/404"), ("batch-outside", outside, "202/403")):
        outer, sub, code = batch_delete(name)
        got = f"{outer}/{sub}"
        check(what, got if got == expected or not code else f"{got}:{code}", expected)
    # A container no identity made: the writers' role can't delete one, so
    # 403, where Contributor's would answer 404.
    status, code = delete_container(f"afk-reach-probe-{tag}")
    check("container-delete", status if status == 403 or not code else f"{status}:{code}", 403)
