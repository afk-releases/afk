"""
An OCI registry, read anonymously, as afk's published releases are read from
ghcr.io/afk-releases/afk (AFK-12421): the transport release_check.py's
checks read through, which the local sample's pull
(deploy/local/images-fetch.py) and an installation's pull into its hub's Zot
(deploy/hub/pull-release.py, publish-release.py) share. Standard library only.

- a read answered 401 with a Bearer challenge asks the challenge's realm for
  an anonymous token for that scope, and reads again with it;
- a blob may redirect, as ghcr.io's do to its CDN: the redirect is followed
  without the token, over HTTPS; a manifest that redirects is refused;
- a manifest asked for by digest is checked against it, and every blob is;
- a registry on loopback is read over TLS without checking its certificate,
  as a kind copy's is; any other is checked against the system's roots.
"""
import hashlib, http.client, json, os, re, ssl, urllib.parse

INDEX_TYPES = ("application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json")
MANIFEST_TYPES = ("application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json")
ACCEPT = ",".join(INDEX_TYPES + MANIFEST_TYPES)
DIGEST = re.compile(r"^sha256:[0-9a-f]{64}$")
# The published releases' own registry and prefix.
PUBLISHED = "ghcr.io/afk-releases/afk"


class Refused(Exception):
    """A release that isn't afk's as published: a key, signature or digest that doesn't hold."""


def sha256(b):
    return "sha256:" + hashlib.sha256(b).hexdigest()


def loopback(host):
    return host in ("localhost", "127.0.0.1", "::1") or host.startswith("127.")


def tls(host):
    """Loopback unchecked; anything else against the system's roots, and AFK_CA_BUNDLE's beside them where it names a file."""
    if loopback(host):
        return ssl._create_unverified_context()
    ctx = ssl.create_default_context()
    if os.environ.get("AFK_CA_BUNDLE"):
        ctx.load_verify_locations(os.environ["AFK_CA_BUNDLE"])
    return ctx


def no_proxy_names():
    """Each domain no_proxy names, without a leading `*` or `.`."""
    names = (os.environ.get("no_proxy") or os.environ.get("NO_PROXY") or "").split(",")
    return [n for n in (n.strip().lstrip("*").lstrip(".") for n in names) if n]


def direct(host):
    """Whether `host` is reached without the proxy: loopback, or a domain no_proxy names, or under one."""
    return loopback(host) or any(host == n or host.endswith("." + n) for n in no_proxy_names())


def proxy_for(host):
    """The `http://host:port` proxy https_proxy names for `host`, or None where no_proxy, or loopback, keeps it direct."""
    proxy = os.environ.get("https_proxy") or os.environ.get("HTTPS_PROXY")
    if not proxy or direct(host):
        return None
    return urllib.parse.urlsplit(proxy if "://" in proxy else f"http://{proxy}")


def bearer_challenge(r):
    """What follows `Bearer ` in a 401's challenge, or None where `r` asks for no token."""
    challenge = r.getheader("WWW-Authenticate") or ""
    if r.status != 401 or not challenge.startswith("Bearer "):
        return None
    return challenge[len("Bearer "):]


def may_follow(kind, what, hops):
    """Refuses a redirect of anything but a blob, and a blob's fourth."""
    if kind != "blobs":
        raise Refused(f"{what} redirects, which afk's pull follows only for a blob")
    if hops > 3:
        raise SystemExit(f"{what} redirects more than three times")


class Registry:
    """One registry, `host[:port]`, read anonymously."""

    def __init__(self, host):
        self.host = host
        self.tokens = {}

    def _open(self, url, headers):
        u = urllib.parse.urlsplit(url)
        if u.scheme != "https":
            raise Refused(f"{url} isn't HTTPS")
        p = proxy_for(u.hostname)
        if p:
            c = http.client.HTTPSConnection(p.hostname, p.port or 80, context=tls(u.hostname), timeout=300)
            c.set_tunnel(u.hostname, u.port or 443)
        else:
            c = http.client.HTTPSConnection(u.hostname, u.port or 443, context=tls(u.hostname), timeout=300)
        c.request("GET", u.path + (f"?{u.query}" if u.query else ""), headers=headers)
        return c.getresponse()

    def _token(self, challenge):
        """An anonymous token for a `Bearer realm=…,service=…,scope=…` challenge."""
        params = dict(re.findall(r'(\w+)="([^"]*)"', challenge))
        realm = params.pop("realm", None)
        if not realm:
            raise SystemExit(f"{self.host} asks for a sign-in afk's pull can't give: {challenge}")
        r = self._open(f"{realm}?{urllib.parse.urlencode(params)}", {})
        body = r.read()
        if r.status != 200:
            raise SystemExit(f"{self.host}'s token endpoint answered {r.status}: the release isn't public, or the registry asks for a sign-in")
        t = json.loads(body)
        return t.get("token") or t.get("access_token")

    def get(self, repo, kind, ref, accept=None):
        """The response to GET /v2/<repo>/<kind>/<ref>, signed in anonymously where asked; a blob's redirect followed, a manifest's refused."""
        path = f"https://{self.host}/v2/{repo}/{kind}/{ref}"
        what = f"{self.host}/{repo}'s {'blob' if kind == 'blobs' else 'manifest'} {ref}"
        return self._followed(self._signed_in(repo, path, accept), path, kind, what)

    def _signed_in(self, repo, path, accept):
        """The response to GET `path`, read again with an anonymous token where the first answers a Bearer challenge."""
        for attempt in (0, 1):
            headers = {"Accept": accept} if accept else {}
            if repo in self.tokens:
                headers["Authorization"] = f"Bearer {self.tokens[repo]}"
            r = self._open(path, headers)
            challenge = bearer_challenge(r)
            if attempt or challenge is None:
                return r
            r.read()
            self.tokens[repo] = self._token(challenge)

    def _followed(self, r, path, kind, what):
        """`r`, or where it redirects, the response at the place it names: a blob's, three hops at most, and never a manifest's."""
        hops = 0
        while r.status in (301, 302, 303, 307, 308):
            r.read()
            hops += 1
            may_follow(kind, what, hops)
            # The registry's token never goes to the redirect's host.
            r = self._open(urllib.parse.urljoin(path, r.getheader("Location")), {})
        return r


    def manifest(self, repo, ref):
        """(body, media type) of a manifest by tag or digest; a digest's body is checked against it."""
        r = self.get(repo, "manifests", ref, ACCEPT)
        body = r.read()
        if r.status != 200:
            raise SystemExit(f"{self.host}/{repo}:{ref} answered {r.status}")
        if ref.startswith("sha256:") and sha256(body) != ref:
            raise Refused(f"{self.host}/{repo}@{ref} answered a manifest of another digest")
        mtype = (r.getheader("Content-Type") or "").split(";")[0]
        return body, (mtype if mtype in INDEX_TYPES + MANIFEST_TYPES else json.loads(body).get("mediaType") or mtype)

    def blob(self, repo, digest, to=None):
        """A blob's bytes, or written to the file `to`, checked against its digest; nothing is left where it doesn't hash."""
        r = self.get(repo, "blobs", digest)
        if r.status != 200:
            r.read()
            raise SystemExit(f"{self.host}/{repo}'s blob {digest} answered {r.status}")
        if to is not None:
            return self._written(r, repo, digest, to)
        body = r.read()
        if sha256(body) != digest:
            raise Refused(f"{repo}'s blob {digest} doesn't hash as named")
        return body

    def _written(self, r, repo, digest, to):
        """`r`'s body streamed to `to` by way of `to.part`, which is removed where it doesn't hash as `digest`."""
        h = hashlib.sha256()
        with open(to + ".part", "wb") as f:
            while chunk := r.read(1 << 20):
                h.update(chunk)
                f.write(chunk)
        if "sha256:" + h.hexdigest() != digest:
            os.remove(to + ".part")
            raise Refused(f"{repo}'s blob {digest} doesn't hash as named")
        os.rename(to + ".part", to)


def split(base):
    """`host[:port]/prefix` as (host, prefix)."""
    host, _, prefix = base.partition("/")
    return host, prefix
