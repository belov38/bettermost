#!/usr/bin/env python3
"""Release notes for a range of main, built from the PRs in it.

    release/notes.py v0.3.0                 # since the previous stable tag
    release/notes.py v0.3.1-nightly.20261210.7   # since the previous tag of any kind
    release/notes.py HEAD --from v0.2.0 --title v0.3.0

Every first-parent commit of the range is a PR: "subject (#N)" for squash merges,
"Merge pull request #N from ..." for merge commits. Anything else is listed as a
direct commit. The notes lead with the PR's ```release-note blocks (NONE and empty
blocks skipped), then a collapsed list of every PR with its author. Needs `gh`.
"""
import argparse
import json
import re
import subprocess
import sys

SQUASH = re.compile(r"\(#(\d+)\)$")
MERGE = re.compile(r"^Merge pull request #(\d+) from ")
COMMENT = re.compile(r"<!--.*?-->", re.S)
NOTE = re.compile(r"```release-note[ \t]*\n(.*?)```", re.S)
PRERELEASE = re.compile(r"-(nightly|rc|beta|alpha)\.")


def git(*args):
    return subprocess.run(["git", *args], check=True, capture_output=True, text=True).stdout.strip()


def previous_tag(to, stable_only):
    args = ["describe", "--tags", "--abbrev=0"]
    if stable_only:
        args += ["--exclude", "*-*"]
    try:
        return git(*args, f"{to}^")
    except subprocess.CalledProcessError:
        return None


def repo_name():
    url = git("remote", "get-url", "origin")
    return re.sub(r"^(https://github.com/|git@github.com:)|\.git$", "", url)


def fetch_prs(repo, numbers):
    owner, name = repo.split("/", 1)
    out = {}
    numbers = sorted(set(numbers))
    for i in range(0, len(numbers), 50):
        chunk = numbers[i:i + 50]
        fields = " ".join(
            f"p{n}: pullRequest(number: {n}) {{ number title body url author {{ login }} }}" for n in chunk)
        query = f'query {{ repository(owner: "{owner}", name: "{name}") {{ {fields} }} }}'
        res = subprocess.run(["gh", "api", "graphql", "-f", f"query={query}"], capture_output=True, text=True)
        # A number that is an issue, not a PR, errors for that alias only; keep the rest.
        data = json.loads(res.stdout or "{}").get("data") or {}
        if not data and res.returncode:
            sys.exit(f"gh api graphql failed: {res.stderr.strip()}")
        for pr in (data.get("repository") or {}).values():
            if pr:
                out[pr["number"]] = pr
    return out


def release_notes(body):
    notes = []
    body = (body or "").replace("\r\n", "\n")
    for block in NOTE.findall(COMMENT.sub("", body)):
        text = " ".join(block.split())
        if text and text.upper() not in ("NONE", "NONE."):
            notes.append(text)
    return notes


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("to", help="tag or commit the release is built from")
    ap.add_argument("--from", dest="since", help="previous tag (default: previous stable tag, or previous tag of any kind for a prerelease)")
    ap.add_argument("--title", help="version shown in the header (default: TO)")
    ap.add_argument("--repo", help="owner/name (default: from the origin remote)")
    a = ap.parse_args()

    title = a.title or a.to
    since = a.since or previous_tag(a.to, stable_only=not PRERELEASE.search(title))
    repo = a.repo or repo_name()
    rng = f"{since}..{a.to}" if since else a.to
    log = git("log", "--first-parent", "--format=%H%x1f%s%x1f%an", rng)
    commits = [line.split("\x1f") for line in log.splitlines() if line]

    entries = []  # (pr number or None, subject, author name)
    for sha, subject, author in commits:
        m = MERGE.match(subject) or SQUASH.search(subject)
        entries.append((int(m.group(1)) if m else None, subject, author, sha))
    prs = fetch_prs(repo, [n for n, *_ in entries if n])

    highlights, changelog, people, noted = [], [], set(), 0
    for number, subject, author, sha in entries:
        pr = prs.get(number) if number else None
        if pr:
            login = (pr.get("author") or {}).get("login") or author
            people.add(login)
            notes = release_notes(pr.get("body"))
            noted += bool(notes)
            for note in notes:
                highlights.append(f"- {note} ([#{number}]({pr['url']}))")
            changelog.append(f"* {pr['title']} by @{login} in {pr['url']}")
        else:
            people.add(author)
            changelog.append(f"* {subject} ({sha[:9]})")

    lines = [f"**{title}** · {len(entries)} change{'s' if len(entries) != 1 else ''}"
             f" from {len(people)} contributor{'s' if len(people) != 1 else ''}", ""]
    if highlights:
        lines += ["## Release notes", "", *highlights, ""]
        rest = len(entries) - noted
        if rest > 0:
            lines += [f"Plus {rest} more change{'s' if rest != 1 else ''} with no release note.", ""]
    elif entries:
        lines += ["No PR in this range has a release note.", ""]
    if changelog:
        lines += ["<details>", "<summary>Full changelog</summary>", "", *changelog, "", "</details>", ""]
    if since:
        lines += [f"**Compare:** https://github.com/{repo}/compare/{since}...{title}"]
    print("\n".join(lines).rstrip())


if __name__ == "__main__":
    main()
