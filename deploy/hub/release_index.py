"""
afk's published release, as its version index names it (AFK-12421): the
index at `<prefix>/release:<first 12 of a commit>`, read through
release_pull.py's registry and held to name that commit, each image and the
chart it names held to the index's own repositories, and, where a commit has
none, the versions the registry does hold. release_check.py checks what it
names against afk's release key. Standard library only.
"""
import http.client, json

from release_pull import DIGEST, Refused, sha256

# The images an afk release names, beside its chart.
IMAGES = ("hub", "runner", "default", "builder", "shell", "agent")


def released(reg, prefix):
    """Each version the registry holds, as `<public commit> (afk <commit>)`, from its index's annotations; [] where it can't say."""
    try:
        r = reg.get(f"{prefix}/release", "tags", "list")
        tags = json.loads(r.read()).get("tags") or [] if r.status == 200 else []
        seen = {}
        for t in tags:
            body, _ = reg.manifest(f"{prefix}/release", t)
            a = json.loads(body).get("annotations") or {}
            seen[sha256(body)] = f"{a.get('org.opencontainers.image.revision', '?')[:12]} (afk {a.get('org.opencontainers.image.version', '?')})"
        return sorted(seen.values())
    except (SystemExit, Refused, OSError, ValueError, http.client.HTTPException):
        return []


def index_manifest(reg, prefix, tag):
    """The manifest at `<prefix>/release:<tag>`; where there is none, the versions the registry does hold are named."""
    try:
        return reg.manifest(f"{prefix}/release", tag)[0]
    except SystemExit:
        held = released(reg, prefix)
        raise SystemExit(f"{reg.host}/{prefix} holds no release of afk {tag}: only released versions are published there"
                         + (f". Check out the public commit of one that is: {', '.join(held)}" if held else ""))


def names_commit(ix, commit):
    """Whether the version index is afk `commit`'s, by its afk commit or its public one."""
    return str(ix.get("commit", "")).startswith(commit) or str(ix.get("publicCommit") or "") == commit


def version_index(reg, prefix, commit):
    """The version index at `<prefix>/release:<first 12 of commit>`, checked to name that commit."""
    tag = commit[:12]
    layers = json.loads(index_manifest(reg, prefix, tag)).get("layers") or []
    digests = [d for d in (l.get("digest") or "" for l in layers) if DIGEST.fullmatch(d)]
    if len(digests) != 1:
        raise Refused(f"{reg.host}/{prefix}/release:{tag} isn't a version index")
    ix = json.loads(reg.blob(f"{prefix}/release", digests[0]))
    if not names_commit(ix, commit):
        raise Refused(f"{reg.host}/{prefix}/release:{tag} names afk {ix.get('commit')}, not {commit}")
    return ix


def artefact(reg, prefix, name, e):
    """(name, repository under the registry, digest) of one entry of the index, its own repository held to it."""
    repo = f"{prefix}/{'charts/afk-cell' if name == 'chart' else name}"
    if e.get("repository") not in (f"{reg.host}/{repo}", repo):
        raise Refused(f"the version index names {name} at {e.get('repository')}, not {reg.host}/{repo}")
    if not DIGEST.fullmatch(e.get("digest") or ""):
        raise Refused(f"the version index names {name} by no digest")
    return name, repo, e["digest"]


def artefacts(reg, prefix, ix):
    """Each image and the chart the index names: (name, repository under the registry, digest), the index's own repository held to it."""
    named = ix.get("images") or {}
    missing = [n for n in IMAGES if n not in named]
    if missing:
        raise Refused(f"the version index names no {missing[0]} image")
    if not ix.get("chart"):
        raise Refused("the version index names no chart")
    return [artefact(reg, prefix, n, named[n]) for n in IMAGES] + [artefact(reg, prefix, "chart", ix["chart"])]
