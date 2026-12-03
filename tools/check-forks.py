#!/usr/bin/env python3
"""Scan recently active forks of upstream Mattermost repositories.

Uses GitHub GraphQL (`forks(orderBy: PUSHED_AT)`) + parallel REST `compare`
calls to surface forks with commits ahead of upstream that are NOT already open
upstream PRs.

Reads component definitions from `UPSTREAM.yaml` and watch/ignore lists from
`FORKS.yaml`. Requires authenticated `gh` CLI and Python 3.9+ (stdlib only).
"""

from __future__ import annotations

import argparse
import concurrent.futures
import datetime as dt
import json
import subprocess
import sys
from pathlib import Path
from typing import Any

FORKS_GRAPHQL_QUERY = """
query($owner: String!, $name: String!, $limit: Int!) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name }
    forks(first: $limit, orderBy: {field: PUSHED_AT, direction: DESC}) {
      totalCount
      nodes {
        nameWithOwner
        pushedAt
        stargazerCount
        isArchived
        licenseInfo { spdxId }
        defaultBranchRef {
          name
          target { ... on Commit { oid committedDate messageHeadline } }
        }
        refs(refPrefix: "refs/heads/", first: 30) {
          nodes {
            name
            target { ... on Commit { oid committedDate messageHeadline } }
          }
        }
      }
    }
  }
}
"""

SINGLE_FORK_GRAPHQL_QUERY = """
query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    pushedAt
    stargazerCount
    isArchived
    licenseInfo { spdxId }
    defaultBranchRef {
      name
      target { ... on Commit { oid committedDate messageHeadline } }
    }
    refs(refPrefix: "refs/heads/", first: 30) {
      nodes {
        name
        target { ... on Commit { oid committedDate messageHeadline } }
      }
    }
  }
}
"""

NOISE_MSG_SUBSTRINGS = (
    "Translations update",
    "Update NOTICE",
    "chore(deps)",
    "Merge branch 'master'",
    "Merge branch 'main'",
    "Merge remote-tracking branch",
    "Sync with upstream",
)

CI_ONLY_PREFIXES = (
    ".github/",
    ".circleci/",
    ".gitlab-ci",
    "CODEOWNERS",
    ".coderabbit",
)


def parse_manifest(path: Path) -> dict[str, Any]:
    """Parse UPSTREAM.yaml / FORKS.yaml using PyYAML when available, or a minimal parser."""
    text = path.read_text(encoding="utf-8")
    try:
        import yaml  # type: ignore
        return yaml.safe_load(text) or {}
    except ImportError:
        pass

    def unquote(val: str) -> Any:
        val = val.strip()
        if not val or val == "[]":
            return [] if val == "[]" else ""
        if (val.startswith('"') and val.endswith('"')) or (val.startswith("'") and val.endswith("'")):
            return val[1:-1]
        if val.isdigit():
            return int(val)
        return val

    data: dict[str, Any] = {}
    section: str | None = None
    cur_sub: str | None = None
    cur_item: dict[str, Any] | None = None
    in_list_field: str | None = None

    for raw in text.splitlines():
        if not raw.strip() or raw.lstrip().startswith("#"):
            continue
        indent = len(raw) - len(raw.lstrip(" "))
        line = raw.strip()

        if indent == 0:
            cur_sub = None
            cur_item = None
            in_list_field = None
            if ":" in line:
                k, v = line.split(":", 1)
                k = k.strip()
                v = v.strip()
                if not v:
                    section = k
                    data[k] = {} if k == "components" else []
                else:
                    data[k] = unquote(v)
                    section = None
            continue

        if section == "components":
            if indent == 2 and line.endswith(":"):
                cur_sub = line[:-1].strip()
                data["components"][cur_sub] = {"excludes": []}
                in_list_field = None
            elif indent == 4 and cur_sub:
                if line.endswith(":"):
                    in_list_field = line[:-1].strip()
                    data["components"][cur_sub].setdefault(in_list_field, [])
                elif ":" in line:
                    in_list_field = None
                    k, v = line.split(":", 1)
                    data["components"][cur_sub][k.strip()] = unquote(v)
            elif indent == 6 and cur_sub and in_list_field and line.startswith("- "):
                data["components"][cur_sub][in_list_field].append(unquote(line[2:]))
        elif section and isinstance(data.get(section), list):
            if indent == 2 and line.startswith("- "):
                cur_item = {}
                data[section].append(cur_item)
                rest = line[2:].strip()
                if ":" in rest:
                    k, v = rest.split(":", 1)
                    cur_item[k.strip()] = unquote(v)
            elif indent == 4 and cur_item is not None and ":" in line:
                k, v = line.split(":", 1)
                cur_item[k.strip()] = unquote(v)

    return data


def gh_api(endpoint: str) -> Any:
    out = subprocess.check_output(["gh", "api", endpoint], text=True, stderr=subprocess.PIPE)
    return json.loads(out)


def gh_graphql(query: str, variables: dict[str, Any]) -> Any:
    cmd = ["gh", "api", "graphql", "-f", f"query={query}"]
    for k, v in variables.items():
        if isinstance(v, int):
            cmd += ["-F", f"{k}={v}"]
        else:
            cmd += ["-f", f"{k}={v}"]
    out = subprocess.check_output(cmd, text=True, stderr=subprocess.PIPE)
    return json.loads(out)


def fetch_open_pr_heads(upstream_repo: str) -> dict[tuple[str, str], int]:
    """Return {(fork_owner_lower, branch): pr_number} for open upstream PRs."""
    mapping: dict[tuple[str, str], int] = {}
    try:
        prs = gh_api(f"repos/{upstream_repo}/pulls?state=open&per_page=100&sort=updated&direction=desc")
    except subprocess.CalledProcessError:
        return mapping
    for pr in prs:
        head = pr.get("head") or {}
        repo = head.get("repo") or {}
        owner = (repo.get("owner") or {}).get("login", "").lower()
        ref = head.get("ref", "")
        if owner and ref:
            mapping[(owner, ref)] = int(pr["number"])
    return mapping


def select_candidate_branches(
    fork: dict[str, Any],
    cutoff_iso: str,
    max_branches: int,
    forced_branch: str | None = None,
) -> list[dict[str, str]]:
    """Pick default branch + up to max_branches recently committed non-default branches."""
    seen: set[str] = set()
    candidates: list[dict[str, str]] = []

    default_ref = fork.get("defaultBranchRef") or {}
    default_name = default_ref.get("name")
    default_target = default_ref.get("target") or {}
    default_oid = default_target.get("oid", "")

    if forced_branch:
        seen.add(forced_branch)
        candidates.append({
            "name": forced_branch,
            "oid": default_oid if forced_branch == default_name else "",
            "date": (default_target.get("committedDate") or fork.get("pushedAt") or "")[:10],
            "headline": default_target.get("messageHeadline") or "",
            "is_default": str(forced_branch == default_name),
        })
    elif default_name:
        seen.add(default_name)
        candidates.append({
            "name": default_name,
            "oid": default_oid,
            "date": (default_target.get("committedDate") or fork.get("pushedAt") or "")[:10],
            "headline": default_target.get("messageHeadline") or "",
            "is_default": "True",
        })

    ref_nodes = (fork.get("refs") or {}).get("nodes") or []
    extras = []
    for ref in ref_nodes:
        rname = ref.get("name")
        target = ref.get("target") or {}
        cdate = target.get("committedDate") or ""
        oid = target.get("oid") or ""
        if not rname or rname in seen or not cdate:
            continue
        if oid and oid == default_oid:
            continue
        if cdate[:10] < cutoff_iso:
            continue
        extras.append({
            "name": rname,
            "oid": oid,
            "date": cdate[:10],
            "headline": target.get("messageHeadline") or "",
            "is_default": "False",
        })

    extras.sort(key=lambda x: x["date"], reverse=True)
    candidates.extend(extras[:max_branches])
    return candidates


def compare_fork_branch(
    upstream_repo: str,
    upstream_default_branch: str,
    tracked_branch: str,
    fork_full_name: str,
    fork_meta: dict[str, Any],
    branch_info: dict[str, str],
    open_pr_heads: dict[tuple[str, str], int],
    reviewed_shas: set[str],
    include_ci_only: bool,
    include_open_prs: bool,
) -> dict[str, Any] | None:
    fork_owner = fork_full_name.split("/")[0]
    branch_name = branch_info["name"]

    # Match upstream base branch intelligently: e.g. for Calls (tracked `v2`, default `main`),
    # compare a fork's `v2` against `v2`, and other branches against upstream's default branch.
    base_branch = tracked_branch if branch_name == tracked_branch else upstream_default_branch

    pr_num = open_pr_heads.get((fork_owner.lower(), branch_name))
    if pr_num and not include_open_prs:
        return None

    try:
        comp = gh_api(f"repos/{upstream_repo}/compare/{base_branch}...{fork_owner}:{branch_name}")
    except subprocess.CalledProcessError:
        return None

    ahead = comp.get("ahead_by", 0)
    behind = comp.get("behind_by", 0)
    if ahead <= 0:
        return None

    commits = comp.get("commits") or []
    head_sha = (commits[-1]["sha"] if commits else branch_info["oid"]) or ""
    if head_sha and head_sha[:8] in reviewed_shas:
        return None

    files = comp.get("files") or []
    filenames = [f.get("filename", "") for f in files]

    if filenames and not include_ci_only:
        if all(fn.startswith(CI_ONLY_PREFIXES) for fn in filenames):
            return None

    touches_enterprise = any(fn.startswith("server/enterprise/") for fn in filenames)
    dir_counts: dict[str, int] = {}
    for fn in filenames:
        parts = fn.split("/")
        key = "/".join(parts[:2]) if len(parts) > 1 else parts[0]
        dir_counts[key] = dir_counts.get(key, 0) + 1
    top_dirs = sorted(dir_counts.items(), key=lambda kv: (-kv[1], kv[0]))[:4]

    recent_commits = []
    for c in reversed(commits):
        msg = c["commit"]["message"].splitlines()[0]
        if any(s in msg for s in NOISE_MSG_SUBSTRINGS):
            continue
        recent_commits.append({
            "sha": c["sha"][:8],
            "date": c["commit"]["committer"]["date"][:10],
            "author": c["commit"]["author"]["name"],
            "message": msg,
        })
        if len(recent_commits) >= 5:
            break

    if not recent_commits and commits:
        c = commits[-1]
        recent_commits.append({
            "sha": c["sha"][:8],
            "date": c["commit"]["committer"]["date"][:10],
            "author": c["commit"]["author"]["name"],
            "message": c["commit"]["message"].splitlines()[0],
        })

    lic = (fork_meta.get("licenseInfo") or {}).get("spdxId") or "UNKNOWN"
    return {
        "fork": fork_full_name,
        "branch": branch_name,
        "base_branch": base_branch,
        "watched": bool(fork_meta.get("_watched")),
        "stars": fork_meta.get("stargazerCount", 0),
        "license": lic,
        "pushed_at": (fork_meta.get("pushedAt") or "")[:10],
        "ahead_by": ahead,
        "behind_by": behind,
        "head_sha": head_sha[:8],
        "open_upstream_pr": pr_num,
        "touches_enterprise": touches_enterprise,
        "files_changed": len(filenames),
        "top_dirs": [f"{d}({n})" for d, n in top_dirs],
        "recent_commits": recent_commits,
        "compare_url": f"https://github.com/{upstream_repo}/compare/{base_branch}...{fork_owner}:{branch_name}",
    }


def scan_component(
    comp_name: str,
    comp_cfg: dict[str, Any],
    watched_list: list[dict[str, Any]],
    ignored_set: set[str],
    reviewed_shas: set[str],
    args: argparse.Namespace,
    cutoff_iso: str,
) -> dict[str, Any]:
    upstream_repo = comp_cfg["repo"]
    tracked_branch = comp_cfg["branch"]
    owner, name = upstream_repo.split("/", 1)

    gql = gh_graphql(FORKS_GRAPHQL_QUERY, {"owner": owner, "name": name, "limit": args.limit})
    repo_data = gql["data"]["repository"]
    upstream_default = repo_data["defaultBranchRef"]["name"]
    total_forks = repo_data["forks"]["totalCount"]
    fork_nodes = repo_data["forks"]["nodes"] or []

    forks_by_name: dict[str, tuple[dict[str, Any], str | None]] = {}
    for fk in fork_nodes:
        full = fk["nameWithOwner"]
        if fk.get("isArchived") or full.lower() in ignored_set:
            continue
        if (fk.get("pushedAt") or "")[:10] < cutoff_iso:
            continue
        forks_by_name[full.lower()] = (fk, None)

    # Always include watched forks for this component even if outside top --limit / --days.
    for w in watched_list:
        if w.get("component") != comp_name:
            continue
        w_repo = w["repo"]
        if w_repo.lower() in ignored_set:
            continue
        w_branch = w.get("branch") or None
        if w_repo.lower() in forks_by_name:
            fk, _ = forks_by_name[w_repo.lower()]
            fk["_watched"] = True
            forks_by_name[w_repo.lower()] = (fk, w_branch)
        else:
            try:
                w_owner, w_name = w_repo.split("/", 1)
                w_data = gh_graphql(SINGLE_FORK_GRAPHQL_QUERY, {"owner": w_owner, "name": w_name})["data"]["repository"]
                if w_data and not w_data.get("isArchived"):
                    w_data["_watched"] = True
                    forks_by_name[w_repo.lower()] = (w_data, w_branch)
            except subprocess.CalledProcessError:
                continue

    open_pr_heads = fetch_open_pr_heads(upstream_repo)

    tasks: list[tuple[str, dict[str, Any], dict[str, str]]] = []
    for _, (fk, forced_branch) in forks_by_name.items():
        full = fk["nameWithOwner"]
        branches = select_candidate_branches(fk, cutoff_iso, args.max_branches, forced_branch)
        for b in branches:
            tasks.append((full, fk, b))

    findings: list[dict[str, Any]] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as pool:
        futs = [
            pool.submit(
                compare_fork_branch,
                upstream_repo,
                upstream_default,
                tracked_branch,
                full,
                fk,
                b,
                open_pr_heads,
                reviewed_shas,
                args.all,
                args.include_open_prs,
            )
            for full, fk, b in tasks
        ]
        for fut in concurrent.futures.as_completed(futs):
            res = fut.result()
            if res:
                findings.append(res)

    findings.sort(key=lambda r: (1 if r["watched"] else 0, r["pushed_at"], r["stars"]), reverse=True)

    return {
        "component": comp_name,
        "upstream": upstream_repo,
        "total_forks": total_forks,
        "scanned_branches": len(tasks),
        "findings": findings,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Scan recently active Mattermost forks for useful commits.")
    parser.add_argument("--component", action="append", help="Component name from UPSTREAM.yaml (repeatable).")
    parser.add_argument("--limit", type=int, default=20, help="Most-recently-pushed forks to fetch per component (default: 20).")
    parser.add_argument("--days", type=int, default=30, help="Only inspect forks/branches pushed within last N days (default: 30).")
    parser.add_argument("--max-branches", type=int, default=3, help="Extra non-default branches per fork to check (default: 3).")
    parser.add_argument("--workers", type=int, default=8, help="Concurrent GitHub compare requests (default: 8).")
    parser.add_argument("--include-open-prs", action="store_true", help="Include fork branches that already have an open upstream PR.")
    parser.add_argument("--all", action="store_true", help="Include CI-only fork diffs.")
    parser.add_argument("--json", action="store_true", help="Emit JSON output.")
    args = parser.parse_args()

    repo_root = Path(__file__).resolve().parent.parent
    upstream_path = repo_root / "UPSTREAM.yaml"
    forks_path = repo_root / "FORKS.yaml"

    if not upstream_path.exists():
        print(f"error: {upstream_path} not found", file=sys.stderr)
        return 1

    upstream = parse_manifest(upstream_path)
    forks_cfg = parse_manifest(forks_path) if forks_path.exists() else {}

    components: dict[str, dict[str, Any]] = upstream.get("components", {})
    watched_list: list[dict[str, Any]] = forks_cfg.get("watched_forks") or []
    ignored_set = {item["repo"].lower() for item in (forks_cfg.get("ignored_forks") or []) if item.get("repo")}
    reviewed_shas = {
        str(item["sha"])[:8]
        for item in (forks_cfg.get("reviewed_commits") or [])
        if item.get("sha")
    }

    selected = args.component or list(components.keys())
    unknown = [c for c in selected if c not in components]
    if unknown:
        print(f"error: unknown component(s): {', '.join(unknown)}", file=sys.stderr)
        return 1

    cutoff_iso = (dt.date.today() - dt.timedelta(days=args.days)).isoformat()

    results = []
    for comp_name in selected:
        try:
            res = scan_component(
                comp_name,
                components[comp_name],
                watched_list,
                ignored_set,
                reviewed_shas,
                args,
                cutoff_iso,
            )
            results.append(res)
        except subprocess.CalledProcessError as exc:
            err = exc.stderr.strip() if exc.stderr else str(exc)
            results.append({"component": comp_name, "error": err, "findings": []})

    if args.json:
        print(json.dumps(results, indent=2))
        return 0

    print(f"=== Bettermost Fork Radar (last {args.days} days, top {args.limit} pushed/repo) ===")
    for res in results:
        if "error" in res:
            print(f"\n[{res['component']}] ERROR: {res['error']}")
            continue
        print(
            f"\n[{res['component']}] {res['upstream']} "
            f"(total forks: {res['total_forks']}, scanned branches: {res['scanned_branches']})"
        )
        if not res["findings"]:
            print("  No active non-PR fork branches ahead of upstream.")
            continue
        for f in res["findings"]:
            tags = []
            if f["watched"]:
                tags.append("WATCHED")
            if f["open_upstream_pr"]:
                tags.append(f"OPEN PR #{f['open_upstream_pr']}")
            if f["touches_enterprise"]:
                tags.append("ENTERPRISE-TOUCHED")
            if f["license"] in ("UNKNOWN", "NOASSERTION"):
                tags.append(f"LICENSE:{f['license']}")
            tag_str = f" [{' | '.join(tags)}]" if tags else ""
            dirs = ", ".join(f["top_dirs"]) if f["top_dirs"] else "no file list"
            print(
                f"  * {f['fork']}:{f['branch']} (★{f['stars']}, {f['license']}, pushed {f['pushed_at']}) "
                f"+{f['ahead_by']}/-{f['behind_by']} vs {f['base_branch']} | {f['files_changed']} files: {dirs}{tag_str}"
            )
            for c in f["recent_commits"][:3]:
                print(f"      {c['sha']} ({c['date']}) {c['message']} — {c['author']}")
            print(f"      compare: {f['compare_url']}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
