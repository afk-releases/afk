#!/usr/bin/env python3
"""
The local sample's images, fetched from a registry into OCI image layouts
(AFK-6948), as images.sh's build writes them: what images.sh does in place
of building. Standard library only, but for openssl in a release's check.

  deploy/local/images-fetch.py <registry host:port> <repository> <tag> <platform> <layout dir>
  deploy/local/images-fetch.py release <registry host/prefix> <afk commit> <platform> <dir> <INSTALL.md>

The first is one image at a tag, this machine's platform alone, from a
registry that holds the images built at the commit, as a kind copy's pod
does (AFK_LOCAL_IMAGES_FROM). Nothing is signed there, so nothing is checked
but each blob's digest.

The second is a version afk published (AFK-12421), as a checkout of
afk-releases/afk takes it: the version index at <prefix>/release:<commit>,
its key trusted only where its fingerprint is the one the INSTALL.md given
names, and every image's and the chart's signature checked against it before
anything is written (deploy/hub/release_check.py), each signature's afk
commit held to the one the checkout holding that INSTALL.md (its docs/) is
published from (AFK-13939). Then, into <dir>:
- <name>-<first 12 of the commit>, a layout of this machine's platform of
  the hub, runner, default and shell images, each a layout already there kept
  only where it names the digest the release names, and fetched over otherwise;
- agent-<tag>, the agent's whole index at the tag the release's chart names
  it by, since the chart names it by that index's digest;
- afk-cell-<version>.tgz, the release's own cell chart package;
- release.env, naming them for images.sh.

The registry is read anonymously, by a token where it asks for one, over TLS
checked against the system's roots (not on loopback, as a kind copy's), and
through https_proxy where that names one. A blob may redirect, and a
manifest may not.
"""
import json, os, re, shutil, sys

HERE = os.path.dirname(os.path.abspath(__file__))
# -I leaves the script's own directory off the path, so its module is named,
# and no __pycache__ is left in the checkout it runs from.
sys.path.insert(0, os.path.join(HERE, "..", "hub"))
sys.dont_write_bytecode = True
import release_check as rc  # noqa: E402
import release_layout as rl  # noqa: E402
import release_pull as rp  # noqa: E402

LOCAL_IMAGES = ("hub", "runner", "default", "shell")


def one(registry, repo, tag, platform, out):
    reg = rp.Registry(registry)
    rl.write_layout((reg, repo, tag), out, f"{repo}:{tag}", platform)
    print(f"✓ {repo}:{tag} ({platform}) from {registry}")


def held(dest):
    """The digest the layout at `dest` names, or None where there is none."""
    try:
        with open(os.path.join(dest, "index.json")) as f:
            return json.load(f)["manifests"][0]["digest"]
    except (OSError, ValueError, KeyError, IndexError):
        return None


def fetched(reg, dest, layout):
    """The layout of `layout`, (repository, digest, the name it takes, its platform), at `dest`, written by way of `dest.tmp`. One already
    there is kept only where it names the digest the release names for it: a sample that built the release's commit, or the tag its chart
    names the agent by, holds its own build under the same name, which is fetched over."""
    repo, digest, ref, plat = layout
    have = held(dest)
    if have and have == (rl.for_platform(reg, repo, digest, plat)[2] if plat else digest):
        print(f"✓ {ref} (fetched before)")
        return
    if have:
        print(f"  {ref} here is {have[:19]}, not the release's, so the release's is fetched over it")
    shutil.rmtree(dest, ignore_errors=True)
    shutil.rmtree(dest + ".tmp", ignore_errors=True)
    rl.write_layout((reg, repo, digest), dest + ".tmp", ref, plat)
    os.rename(dest + ".tmp", dest)
    print(f"✓ {ref} ({plat or 'every platform'})")


def release(base, commit, platform, out, install_md):
    checkout = os.path.dirname(os.path.dirname(os.path.abspath(install_md)))
    reg, prefix, ix, _key, arts, pin, _signed = rc.checked(base, commit, checkout)
    at = {name: (repo, digest) for name, repo, digest in arts}
    commit = pin.commit
    short = commit[:12]
    print(f"✓ afk {short}'s release at {base}: its key is afk's release key, and every image and the chart carry its signature, for afk {short}"
          " or, where the release carried the chart, the commit that built it")
    os.makedirs(out, exist_ok=True)
    version = ix["chart"]["version"]
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", str(version)):
        raise rp.Refused(f"the version index names the chart's version as {version}")
    tgz = os.path.join(out, f"afk-cell-{version}.tgz")
    if not os.path.exists(tgz):
        rl.chart_package(reg, *at["chart"], tgz)
    tag = rl.chart_agent_tag(tgz, at["agent"][1])
    layouts = [(name, f"{name}-{short}", f"afk/{name}:{short}", platform) for name in LOCAL_IMAGES] + [("agent", f"agent-{tag}", f"afk/agent:{tag}", None)]
    for name, dirname, ref, plat in layouts:
        fetched(reg, os.path.join(out, dirname), (*at[name], ref, plat))
    with open(os.path.join(out, "release.env"), "w") as f:
        f.write(f"RELEASE_COMMIT={commit}\nRELEASE_SHORT={short}\nAGENT_TAG={tag}\nCHART_TGZ={tgz}\n")


try:
    if sys.argv[1] == "release":
        release(*sys.argv[2:7])
    else:
        one(*sys.argv[1:6])
except rp.Refused as e:
    raise SystemExit(f"✗ refused, before anything ran: {e}")
