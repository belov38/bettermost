#!/usr/bin/env python3
"""Verify that server-test matrix shards in .github/workflows/ci.yml partition
all Go tests in ./channels/api4 and ./channels/app with 100% coverage and zero
duplicates, using Go's own RE2 matcher (`go test -list`).
"""

from __future__ import annotations

import collections
import pathlib
import re
import shutil
import subprocess
import sys

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
CI_YML = REPO_ROOT / ".github" / "workflows" / "ci.yml"
SERVER_DIR = REPO_ROOT / "server"
SHARDED_PACKAGES = ("./channels/api4", "./channels/app")

SYNTHETIC_EDGE_NAMES = [
    "Test",
    "Test_underscore",
    "Test0Digit",
    "Testlower",
    "TestA",
    "TestB",
    "TestC",
    "TestCa",
    "TestCh",
    "TestCr",
    "TestCreateUser",
    "TestD",
    "TestE",
    "TestF",
    "TestG",
    "TestGa",
    "TestGe",
    "TestGen",
    "TestGet",
    "TestGet_",
    "TestGet0",
    "TestGetA",
    "TestGetC",
    "TestGetD",
    "TestGetP",
    "TestGetQ",
    "TestGetZ",
    "TestGo",
    "TestH",
    "TestI",
    "TestJ",
    "TestK",
    "TestL",
    "TestM",
    "TestN",
    "TestO",
    "TestP",
    "TestQ",
    "TestR",
    "TestS",
    "TestT",
    "TestU",
    "TestV",
    "TestW",
    "TestX",
    "TestY",
    "TestZ",
]


def parse_matrix_shards(ci_path: pathlib.Path) -> dict[str, list[tuple[str, str]]]:
    text = ci_path.read_text(encoding="utf-8")
    shards: dict[str, list[tuple[str, str]]] = collections.defaultdict(list)

    try:
        import yaml  # type: ignore

        data = yaml.safe_load(text)
        entries = (
            data.get("jobs", {})
            .get("server-test", {})
            .get("strategy", {})
            .get("matrix", {})
            .get("include", [])
        )
        for entry in entries:
            pkg = entry.get("pkgs", "")
            if pkg in SHARDED_PACKAGES:
                shards[pkg].append((str(entry["name"]), str(entry.get("run", ""))))
        return shards
    except ImportError:
        pass

    # Zero-dependency fallback for inline matrix entries:
    # - { name: ..., pkgs: ./channels/api4, run: '...', ... }
    in_server_test = False
    entry_re = re.compile(
        r"-\s*\{\s*name:\s*([^,}]+),\s*pkgs:\s*([^,}]+),\s*run:\s*'([^']*)'"
    )
    for line in text.splitlines():
        if re.match(r"^\s{2}server-test:\s*$", line):
            in_server_test = True
            continue
        if in_server_test and re.match(r"^\s{2}[a-zA-Z0-9_-]+:\s*$", line):
            break
        if not in_server_test:
            continue
        m = entry_re.search(line)
        if m:
            name = m.group(1).strip().strip("'\"")
            pkg = m.group(2).strip().strip("'\"")
            run_rx = m.group(3)
            if pkg in SHARDED_PACKAGES:
                shards[pkg].append((name, run_rx))
    return shards


def go_cmd() -> list[str]:
    if shutil.which("mise"):
        return ["mise", "exec", "--", "go"]
    if shutil.which("go"):
        return ["go"]
    raise RuntimeError("neither 'mise' nor 'go' found in PATH")


def go_test_list(pkg: str, pattern: str) -> list[str]:
    cmd = [*go_cmd(), "test", "-list", pattern, pkg]
    proc = subprocess.run(
        cmd,
        cwd=SERVER_DIR,
        text=True,
        capture_output=True,
        check=False,
    )
    if proc.returncode != 0:
        sys.stderr.write(f"Command failed: {' '.join(cmd)}\n{proc.stderr}\n")
        sys.exit(proc.returncode)
    tests: list[str] = []
    for line in proc.stdout.splitlines():
        line = line.strip()
        if line.startswith("Test"):
            tests.append(line)
    return tests


def verify_package(pkg: str, pkg_shards: list[tuple[str, str]]) -> bool:
    ok = True
    if not pkg_shards:
        print(f"FAIL {pkg}: no shards defined in {CI_YML}", file=sys.stderr)
        return False

    all_tests = go_test_list(pkg, "^Test")
    if not all_tests:
        print(f"FAIL {pkg}: go test -list '^Test' returned 0 tests", file=sys.stderr)
        return False

    seen: dict[str, list[str]] = collections.defaultdict(list)
    print(f"=== {pkg} ({len(all_tests)} tests across {len(pkg_shards)} shards) ===")
    for name, run_rx in pkg_shards:
        if not run_rx:
            print(f"FAIL {pkg} shard '{name}': empty run regex", file=sys.stderr)
            ok = False
            continue
        matched = go_test_list(pkg, run_rx)
        print(f"  {name:24s}: {len(matched):4d} tests  run={run_rx}")
        if not matched:
            print(f"FAIL {pkg} shard '{name}': matched 0 tests", file=sys.stderr)
            ok = False
        for t in matched:
            seen[t].append(name)

    missing = [t for t in all_tests if t not in seen]
    dups = {t: owners for t, owners in seen.items() if len(owners) > 1}
    extra = [t for t in seen if t not in set(all_tests)]

    if missing:
        ok = False
        print(f"FAIL {pkg}: {len(missing)} missed tests: {missing[:10]}", file=sys.stderr)
    if dups:
        ok = False
        sample = list(dups.items())[:10]
        print(f"FAIL {pkg}: {len(dups)} duplicate tests: {sample}", file=sys.stderr)
    if extra:
        ok = False
        print(f"FAIL {pkg}: {len(extra)} unexpected tests: {extra[:10]}", file=sys.stderr)

    # Also verify synthetic edge-case names form a complete disjoint partition.
    compiled = [(name, re.compile(rx)) for name, rx in pkg_shards if rx]
    for synth in SYNTHETIC_EDGE_NAMES:
        owners = [name for name, cre in compiled if cre.search(synth)]
        if len(owners) != 1:
            ok = False
            print(
                f"FAIL {pkg}: synthetic name '{synth}' matched {len(owners)} shards ({owners})",
                file=sys.stderr,
            )

    if ok:
        print(f"  OK: 100% coverage ({len(all_tests)}/{len(all_tests)}), 0 missing, 0 duplicates")
    return ok


def main() -> int:
    shards = parse_matrix_shards(CI_YML)
    all_ok = True
    for pkg in SHARDED_PACKAGES:
        if not verify_package(pkg, shards.get(pkg, [])):
            all_ok = False
    return 0 if all_ok else 1


if __name__ == "__main__":
    sys.exit(main())
