#!/usr/bin/env python3
"""
An installation's pin, made into the release its hub runs (AFK-12421): for
an installation that pulls afk's published releases rather than building
afk itself, as examples/azure and examples/aws start one. Run it from a
checkout of afk-releases/afk at the pin, after each change of afk.commit:

  afk/deploy/hub/pull-release.py hub

It reads the installation's afk.commit (beside its hub directory), a commit
of afk-releases/afk, finds the version afk published at that commit in
ghcr.io/afk-releases/afk, whose version index is tagged with it (or the
registry and prefix AFK_RELEASES_FROM names), trusts the version index's key
only where its fingerprint is the one this checkout's docs/INSTALL.md gives,
and checks every image's and the chart's signature against it
(release_check.py), and the afk commit each signature names against the one
this checkout's history says it may name (AFK-13939). Then it writes, for
the commit that moves the pin:

- hub/release.json, as Install now writes one for a hub whose release a cell
  built, but naming the registry in place of the cell: each image and the
  chart by digest, each one's signature, the key, and under "commits" the
  afk commit each one's signature names. The hub delivery's install.sh then
  copies each into the hub's Zot (publish-release.py), checking every
  signature again, and its commit against "commits";
- the hub's values that name them: image.digest, cells.chart's version,
  digest and agentImage, and cells.sessions' runner, builder and toolchain
  image.

Nothing is copied here, and no cluster is reached. Standard library only,
but for openssl.
"""
import json, os, re, subprocess, sys, tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
# -I leaves the script's own directory off the path, so its sibling is named,
# and no __pycache__ is left in the checkout it runs from.
sys.path.insert(0, HERE)
sys.dont_write_bytecode = True
import release_check as rc  # noqa: E402
import release_index as ri  # noqa: E402
import release_layout as rl  # noqa: E402
import release_pull as rp  # noqa: E402

AFK = os.path.abspath(os.path.join(HERE, "..", ".."))


def pin_of(inst):
    path = os.path.join(inst, "..", "afk.commit")
    pin = open(path).read().strip() if os.path.exists(path) else ""
    if not re.fullmatch(r"[0-9a-f]{40}", pin):
        raise SystemExit(f"{os.path.normpath(path)} names no afk commit: it is one line, a full commit of afk-releases/afk that a release names")
    return pin


def checkout_at(pin):
    """Refuses a run from a checkout of afk at anything but the pin: its INSTALL.md is what trusts the key."""
    head = subprocess.run(["git", "-C", AFK, "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip()
    if head != pin:
        raise SystemExit(f"this afk checkout is at {head[:12] or 'no commit'}, not at the pin {pin[:12]}: check afk out at the pin "
                         "(docs/INSTALL.md, The pin), and run this from there")


KEY_LINE = re.compile(r"^(\s*)([A-Za-z0-9_]+):(\s*)(.*)$")


def key_lines(lines):
    """Each (line's index, its match, the YAML path of the key it sets), a comment's line passed over."""
    stack = []
    for i, line in enumerate(lines):
        m = KEY_LINE.match(line)
        if not m or line.lstrip().startswith("#"):
            continue
        indent = len(m.group(1))
        while stack and stack[-1][0] >= indent:
            stack.pop()
        stack.append((indent, m.group(2)))
        yield i, m, tuple(k for _, k in stack)


def with_value(m, value):
    """The key line `m` matched, its value `value`, any comment kept."""
    comment = re.search(r"(\s+#.*)$", m.group(4))
    return f"{m.group(1)}{m.group(2)}: {value}{comment.group(1) if comment else ''}"


def set_values(text, wanted):
    """`text` with each (path, value) in `wanted` set on the line its YAML path names, any comment kept; refuses a path it lacks."""
    lines, done = text.split("\n"), set()
    for i, m, path in key_lines(lines):
        if path in wanted:
            lines[i] = with_value(m, wanted[path])
            done.add(path)
    missing = [".".join(p) for p in wanted if p not in done]
    if missing:
        raise SystemExit(f"the hub's values have no {', '.join(missing)} to set")
    return "\n".join(lines)


def main(inst):
    inst = os.path.abspath(inst)
    pin = pin_of(inst)
    checkout_at(pin)
    base = os.environ.get("AFK_RELEASES_FROM") or rp.PUBLISHED
    try:
        reg, prefix, ix, key, arts, at_pin, signed = rc.checked(base, pin, AFK)
        at = {name: digest for name, _repo, digest in arts}
        with tempfile.TemporaryDirectory() as d:
            tgz = os.path.join(d, "afk-cell.tgz")
            package = rl.chart_package(reg, f"{prefix}/charts/afk-cell", at["chart"], tgz)
            agent_tag = rl.chart_agent_tag(tgz, at["agent"])
    except rp.Refused as e:
        raise SystemExit(f"✗ refused: {e}")
    short, version = at_pin.commit[:12], ix["chart"]["version"]
    release = {
        "commit": at_pin.commit,
        "registry": base,
        "key": key,
        "commits": signed,
        "images": [{"from": f"release/{n}", "digest": at[n], "to": f"afk/{n}", "tag": agent_tag if n == "agent" else short,
                    "signature": ix["images"][n]["signature"]} for n in ri.IMAGES],
        "chart": {"from": "release/charts/afk-cell", "digest": at["chart"], "to": "afk/charts/afk-cell", "tag": version,
                  "signature": ix["chart"]["signature"]},
    }
    with open(os.path.join(inst, "release.json"), "w") as f:
        f.write(json.dumps(release, indent=2) + "\n")
    values = os.path.join(inst, "values.yaml")
    text = set_values(open(values).read(), {
        ("image", "digest"): at["hub"],
        ("cells", "chart", "version"): version,
        ("cells", "chart", "digest"): package,
        ("cells", "chart", "agentImage"): f"afk/agent:{agent_tag}@{at['agent']}",
        ("cells", "sessions", "runner"): f"afk/runner:{short}",
        ("cells", "sessions", "builder"): f"afk/builder:{short}",
        ("cells", "sessions", "toolchain", "image"): f"afk/default:{short}",
    })
    with open(values, "w") as f:
        f.write(text)
    print(f"✓ afk {short}, as published at {base}: every signature checked against afk's release key, and the afk commit each names against the pin")
    print(f"✓ {os.path.relpath(os.path.join(inst, 'release.json'))} and {os.path.relpath(values)} name it: commit them with afk.commit,"
          " and the hub's delivery copies it into the hub's Zot")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("usage: deploy/hub/pull-release.py <hub directory>")
    main(sys.argv[1])
