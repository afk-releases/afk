# The sandbox runner's sign-in for a throwaway run (AFK-3162): the one place
# in the pod that holds the runner's federated token, as the `auth` sidecar
# of terraform-throwaway's Job (src/lib/delivery/throwaway-job.ts).
#
# The workload identity webhook projects the token into this container
# alone; the run's own container, where Terraform and its providers run
# branch code as uid 1000, holds no token, file or variable of it, and shares
# only the pod's network with this one. So Terraform's file() can't read a
# credential: a provider signs in by asking here, over loopback, as Azure's
# managed identity endpoint, and gets an access token for one resource.
#
# It answers GET /metadata/identity/oauth2/token?resource=<r> (or scope=)
# where the request carries `Metadata: true` (the IMDS form azurerm, azuread
# and the azurerm backend use) or `X-IDENTITY-HEADER` equal to
# IDENTITY_HEADER (the App Service form azidentity uses). It trades the
# federated token at Entra, through the sandbox's proxy (HTTPS_PROXY), and
# keeps each resource's token until five minutes before it expires.
# GET /afk/life answers how long the projected token lives, from its own
# claims, with the tenant and client id the providers name: never the
# token. Everything else is 404.
import base64
import json
import os
import signal
import sys
import threading
import time
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get("AFK_TOKEN_PORT", "50342"))
TOKEN_FILE = os.environ["AZURE_FEDERATED_TOKEN_FILE"]
CLIENT = os.environ["AZURE_CLIENT_ID"]
TENANT = os.environ["AZURE_TENANT_ID"]
AUTHORITY = os.environ.get("AZURE_AUTHORITY_HOST", "https://login.microsoftonline.com/")
HEADER = os.environ.get("IDENTITY_HEADER", "")

cache = {}
lock = threading.Lock()


def life():
    payload = open(TOKEN_FILE).read().split(".")[1]
    claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
    return int(claims["exp"]) - int(claims["iat"])


def trade(resource):
    scope = resource.rstrip("/") + "/.default" if not resource.endswith("/.default") else resource
    with lock:
        hit = cache.get(scope)
        if hit and hit["expires_on"] - 300 > time.time():
            return hit
        body = urllib.parse.urlencode({
            "client_id": CLIENT,
            "scope": scope,
            "grant_type": "client_credentials",
            "client_assertion_type": "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
            "client_assertion": open(TOKEN_FILE).read().strip(),
        }).encode()
        url = AUTHORITY.rstrip("/") + "/" + TENANT + "/oauth2/v2.0/token"
        with urllib.request.urlopen(urllib.request.Request(url, data=body), timeout=30) as r:
            got = json.load(r)
        entry = {"access_token": got["access_token"], "expires_in": int(got["expires_in"]), "expires_on": int(time.time()) + int(got["expires_in"]), "resource": resource}
        cache[scope] = entry
        return entry


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass  # Never a token in a log: requests aren't logged at all.

    def reply(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        url = urllib.parse.urlparse(self.path)
        if url.path == "/afk/life":
            return self.reply(200, {"seconds": life(), "tenant": TENANT, "client": CLIENT})
        if url.path != "/metadata/identity/oauth2/token":
            return self.reply(404, {"error": "not_found"})
        imds = self.headers.get("Metadata", "").lower() == "true"
        appservice = bool(HEADER) and self.headers.get("X-IDENTITY-HEADER", "") == HEADER
        if not (imds or appservice):
            return self.reply(400, {"error": "invalid_request", "error_description": "Metadata header required"})
        q = urllib.parse.parse_qs(url.query)
        resource = (q.get("resource") or q.get("scope") or [""])[0]
        if not resource:
            return self.reply(400, {"error": "invalid_request", "error_description": "no resource"})
        try:
            t = trade(resource)
        except Exception as e:  # noqa: BLE001 - the reason, never a token, goes back to the provider asking
            return self.reply(502, {"error": "trade_failed", "error_description": str(e)[:300]})
        self.reply(200, {
            "access_token": t["access_token"],
            "expires_in": str(max(0, t["expires_on"] - int(time.time()))),
            "expires_on": str(t["expires_on"]),
            "not_before": str(int(time.time()) - 60),
            "resource": resource,
            "token_type": "Bearer",
            "client_id": CLIENT,
        })


if __name__ == "__main__":
    # As the sidecar's PID 1 the kernel drops a TERM with no handler, so the
    # kubelet's stop at the run's end would wait out the grace period and kill
    # it with a 137 that reads as a memory kill (AFK-10986): end at once, 0.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    # The port it bound, which is PORT but where PORT is 0, as the suite gives it (AFK-11448).
    print(f"token server on 127.0.0.1:{server.server_address[1]}", file=sys.stderr, flush=True)
    server.serve_forever()
