#!/usr/bin/env python3
"""Check upstream Mattermost repositories against UPSTREAM.yaml.

Reports:
1. New commits on each tracked upstream branch after `watermark_commit`.
2. Status/HEAD changes on tracked open/adapted PRs in `tracked_prs`.
3. Recent GitHub Security Advisories published after `watermark_date`.

Requires `gh` CLI (authenticated) and Python 3.9+ (no third-party packages).
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Any


def parse_simple_yaml(text: str) -> dict[str, Any]:
    """Parse the structured subset of YAML used by UPSTREAM.yaml (no PyYAML required)."""
    try:
        import yaml  # type: ignore
        return yaml.safe_load(text)
    except ImportError:
        pass

    def unquote(val: str) -> Any:
        val = val.strip()
        if not val:
            return ""
        if (val.startswith('"') and val.endswith('"')) or (val.startswith("'") and val.endswith("'")):
            return val[1:-1]
        if val.isdigit():
            return int(val)
        return val

    data: dict[str, Any] = {"components": {}, "tracked_prs": [], "skipped_prs": []}
    section: str | None = None
    cur_comp: str | None = None
    in_excludes = False
    cur_item: dict[str, Any] | None = None

    for raw in text.splitlines():
        if not raw.strip() or raw.lstrip().startswith("#"):
            continue
        indent = len(raw) - len(raw.lstrip(" "))
        line = raw.strip()

        if indent == 0:
            cur_comp = None
            in_excludes = False
            cur_item = None
            if line.startswith("components:"):
                section = "components"
            elif line.startswith("tracked_prs:"):
                section = "tracked_prs"
            elif line.startswith("skipped_prs:"):
                section = "skipped_prs"
            elif ":" in line:
                k, v = line.split(":", 1)
                data[k.strip()] = unquote(v)
                section = None
            continue

        if section == "components":
            if indent == 2 and line.endswith(":"):
                cur_comp = line[:-1].strip()
                data["components"][cur_comp] = {"excludes": []}
                in_excludes = False
            elif indent == 4 and cur_comp:
                if line == "excludes:":
                    in_excludes = True
                elif ":" in line:
                    in_excludes = False
                    k, v = line.split(":", 1)
                    data["components"][cur_comp][k.strip()] = unquote(v)
            elif indent == 6 and cur_comp and in_excludes and line.startswith("- "):
                data["components"][cur_comp]["excludes"].append(unquote(line[2:]))
        elif section in ("tracked_prs", "skipped_prs"):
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


def main() -> int:
    repo_root = Path(__file__).resolve().parent.parent
    manifest_path = repo_root / "UPSTREAM.yaml"
    if not manifest_path.exists():
        print(f"error: {manifest_path} not found", file=sys.stderr)
        return 1

    manifest = parse_simple_yaml(manifest_path.read_text(encoding="utf-8"))
    components: dict[str, dict[str, Any]] = manifest.get("components", {})
    tracked_prs: list[dict[str, Any]] = manifest.get("tracked_prs", [])
    skipped_prs: list[dict[str, Any]] = manifest.get("skipped_prs", [])

    skipped_set = {(p["repo"], int(p["pr"])) for p in skipped_prs}
    tracked_set = {(p["repo"], int(p["pr"])) for p in tracked_prs}

    print("=== 1. Component Watermarks vs Upstream ===")
    for name, cfg in components.items():
        repo = cfg["repo"]
        branch = cfg["branch"]
        wm = cfg["watermark_commit"]
        wm_date = cfg.get("watermark_date", "")
        try:
            comp = gh_api(f"repos/{repo}/compare/{wm}...{branch}")
        except subprocess.CalledProcessError as exc:
            print(f"  [{name}] ERROR comparing {repo} {wm}...{branch}: {exc.stderr.strip()}")
            continue

        ahead = comp.get("ahead_by", 0)
        commits = comp.get("commits", [])
        status = "UP TO DATE" if ahead == 0 else f"+{ahead} commits ahead"
        print(f"  [{name}] {repo} ({branch}) @ {wm} ({wm_date}): {status}")

        shown = 0
        for c in reversed(commits):
            msg = c["commit"]["message"].splitlines()[0]
            if any(x in msg for x in ("Translations update", "Update NOTICE", "chore(deps)")):
                continue
            pr_match = re.search(r"\(#(\d+)\)\s*$", msg)
            pr_num = int(pr_match.group(1)) if pr_match else None
            tag = ""
            if pr_num and (repo, pr_num) in skipped_set:
                tag = " [SKIPPED]"
            elif pr_num and (repo, pr_num) in tracked_set:
                tag = " [ALREADY TRACKED]"
            print(f"      {c['sha'][:8]} ({c['commit']['committer']['date'][:10]}) {msg}{tag}")
            shown += 1
            if shown >= 15:
                remaining = len(commits) - shown
                if remaining > 0:
                    print(f"      ... ({remaining} more commits)")
                break

    print("\n=== 2. Tracked Open / Adapted PRs ===")
    for item in tracked_prs:
        repo = item["repo"]
        pr = item["pr"]
        saved_state = item.get("upstream_state") or item.get("upstream_state_at_import", "")
        saved_head = item.get("upstream_head_sha", "")
        try:
            live = gh_api(f"repos/{repo}/pulls/{pr}")
        except subprocess.CalledProcessError as exc:
            print(f"  {repo}#{pr}: ERROR fetching PR: {exc.stderr.strip()}")
            continue

        live_state = "merged" if live.get("merged") else live.get("state", "unknown")
        live_head = live["head"]["sha"]
        changes = []
        if live_state != saved_state:
            changes.append(f"state {saved_state} -> {live_state}")
        if saved_head and live_head != saved_head:
            changes.append(f"head {saved_head[:8]} -> {live_head[:8]}")
        flag = "UNCHANGED" if not changes else "CHANGED: " + ", ".join(changes)
        print(f"  {repo}#{pr} [{item.get('status')}] -> {flag} | {item.get('title')}")

    print("\n=== 3. Recent GitHub Security Advisories ===")
    any_advisory = False
    for name, cfg in components.items():
        repo = cfg["repo"]
        wm_date = cfg.get("watermark_date", "")
        try:
            advisories = gh_api(f"repos/{repo}/security-advisories?per_page=10")
        except subprocess.CalledProcessError:
            continue
        for adv in advisories:
            pub = (adv.get("published_at") or "")[:10]
            if not wm_date or pub >= wm_date:
                any_advisory = True
                cve = adv.get("cve_id") or adv.get("ghsa_id")
                sev = adv.get("severity", "unknown")
                print(f"  [{name}] {pub} {cve} ({sev}): {adv.get('summary')}")
    if not any_advisory:
        print("  No new published security advisories since component watermarks.")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
