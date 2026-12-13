#!/usr/bin/env python3
"""Pre-release full-CI gate for WoWSP (AGENTS.md §5).

Under the 2026-11-06 trigger policy a trunk push runs only the sub-minute
cache-policy check (`ci-cache.yml`); the full `ci.yml` (fmt, clippy, anyhow
policy, cargo check, portable check, workspace tests, frontend
typecheck/tests/lint/builds, RPC parity, i18n, licenses, docs, in-game
probe, npm audit, relay, cargo-deny, E2E) is dispatch-only. A commit can
therefore sit on master for weeks with no compile or test proof at all --
the 0.6.13 prep found `cargo test --workspace` red since #2185, twelve days
after the fixture drifted, because nothing on trunk ever ran it.

Before pushing a release tag, dispatch the whole suite on master and require
every job to conclude green. The tag must then be pushed on the exact commit
the green run verified (the run's `headSha`), never on a later tip: the tag
is the release decision and the released binary is built from that commit.

Usage:
  python scripts/release_check.py                     dispatch ci.yml on master, wait
  python scripts/release_check.py --ref <branch>      gate another ref
  python scripts/release_check.py --run-id 123456789  audit an existing run instead
  python scripts/release_check.py --wait-minutes 90   wait budget (default 90)
  python scripts/release_check.py --waive-queued      accept still-queued jobs as the
                                                      §8.2 environmental class (recorded)
  python scripts/release_check.py --self-test         offline classifier fixtures

Exit codes:
  0  every job green (or queued-and-waived on record)
  1  a code-level failure (a check ran and failed, or timed out) — fix it,
     never tag around it
  2  inconclusive: a job was still queued/running past the budget (rerun, or
     waive the never-started jobs on record with --waive-queued — a job that
     IS running is never waivable, its verdict simply does not exist yet), or
     a job never produced a verdict at all (cancelled / superseded by a newer
     dispatch / the runner failed to start it) — rerun the gate

All network access goes through the `gh` CLI against api.github.com; this
script performs no direct HTTP. `just release-check` wraps the same script.
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
import time
from typing import Any

WORKFLOW = "ci.yml"
DEFAULT_REF = "master"
POLL_SECONDS = 30

# A job that concluded in one of these never ran its checks; neither is a
# green light for a release, so they are informational only.
OK_CONCLUSIONS = {"success", "skipped", "neutral"}
# The job ran its checks and they did not pass. This is the only class that
# names a code-level failure.
FAIL_CONCLUSIONS = {"failure", "timed_out"}
# The job never produced a verdict: a newer run in the same concurrency group
# superseded it (cancelled / stale), the runner failed to start it, or GitHub
# parked it. Calling these "code-level failures" (the first version did) sends
# the maintainer hunting a bug that does not exist; calling them green would
# be worse. They are INCONCLUSIVE: rerun the gate.
NO_VERDICT_CONCLUSIONS = {"cancelled", "stale", "startup_failure", "action_required"}
# A job that never started is the §8.2 environmental class (runner
# congestion); a job that is running carries no verdict yet and must never be
# waived -- the release gate waits for it either way.
QUEUED_STATUSES = {"queued", "requested", "waiting", "pending"}
RUNNING_STATUSES = {"in_progress"}


def eprint(*args: object) -> None:
    print(*args, file=sys.stderr)


def gh(args: list[str]) -> str:
    """Run the `gh` CLI (the repo-standard egress tool) and return stdout."""
    exe = shutil.which("gh")
    if exe is None:
        eprint(
            "error: gh CLI not found on PATH — install https://cli.github.com "
            "and run `gh auth login` first."
        )
        raise SystemExit(1)
    proc = subprocess.run(
        [exe, *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if proc.returncode != 0:
        eprint(f"error: gh {' '.join(args)} failed:\n{proc.stderr.strip()}")
        raise SystemExit(1)
    return proc.stdout


def classify(jobs: list[dict[str, Any]]) -> dict[str, list[str]]:
    """Split the run's jobs into failed / running / queued / no-verdict / ok."""
    failed: list[str] = []
    running: list[str] = []
    queued: list[str] = []
    no_verdict: list[str] = []
    ok: list[str] = []
    for job in jobs:
        name = str(job.get("name") or job.get("display_id") or "?")
        conclusion = (job.get("conclusion") or "").lower()
        status = (job.get("status") or "").lower()
        if conclusion in FAIL_CONCLUSIONS:
            failed.append(name)
        elif conclusion in NO_VERDICT_CONCLUSIONS:
            no_verdict.append(f"{name} ({conclusion})")
        elif conclusion in OK_CONCLUSIONS:
            ok.append(name)
        elif status in RUNNING_STATUSES:
            running.append(name)
        elif status in QUEUED_STATUSES or not conclusion:
            queued.append(name)
        else:
            # An unknown terminal conclusion must not pass silently.
            failed.append(f"{name} ({conclusion or status or 'unknown'})")
    return {
        "failed": failed,
        "running": running,
        "queued": queued,
        "no_verdict": no_verdict,
        "ok": ok,
    }


def verdict(
    jobs: list[dict[str, Any]], *, waive_queued: bool
) -> tuple[int, dict[str, list[str]]]:
    """Map a job list to (exit code, classification). Pure.

    A running job is never waivable: its verdict simply does not exist yet.
    Only a job that never left the queue can be waived as the §8.2
    environmental class. A job with no verdict (cancelled, superseded, never
    started) is inconclusive the same way and for the same reason.
    """
    parts = classify(jobs)
    if parts["failed"]:
        return 1, parts
    if parts["running"] or parts["no_verdict"]:
        return 2, parts
    if parts["queued"]:
        return (0 if waive_queued else 2), parts
    return 0, parts


def dispatch(ref: str) -> None:
    print(f"dispatching {WORKFLOW} on {ref} ...")
    gh(["workflow", "run", WORKFLOW, "--ref", ref])


def newest_run(ref: str, since_epoch: float) -> dict[str, Any] | None:
    """Newest workflow_dispatch run on `ref` created after the dispatch."""
    raw = gh(
        [
            "run",
            "list",
            "--workflow",
            WORKFLOW,
            "--branch",
            ref,
            "--limit",
            "15",
            "--json",
            "databaseId,event,createdAt,status,headSha,url",
        ]
    )
    runs = json.loads(raw or "[]")
    fresh: list[dict[str, Any]] = []
    for run in runs:
        if str(run.get("event")) != "workflow_dispatch":
            continue
        created = str(run.get("createdAt") or "")
        # createdAt is ISO-8601 Z; a conservative string compare against the
        # dispatch stamp is enough because runs are minute-separated.
        stamp = time.strftime("%Y-%m-%dT%H:%M", time.gmtime(since_epoch))
        if created >= stamp:
            fresh.append(run)
    return fresh[0] if fresh else None


def load_run(run_id: str) -> dict[str, Any]:
    raw = gh(
        [
            "run",
            "view",
            str(run_id),
            "--json",
            "status,conclusion,headSha,jobs,url",
        ]
    )
    return json.loads(raw)


def print_table(run: dict[str, Any]) -> None:
    print(f"run: {run.get('url') or '?'}  head={run.get('headSha') or '?'}")
    for job in run.get("jobs") or []:
        print(
            f"  {job.get('name', '?'):<48} "
            f"{(job.get('status') or '?'):<12} {job.get('conclusion') or '-'}"
        )


def snapshot(run_id: str) -> dict[str, Any]:
    run = load_run(run_id)
    parts = classify(run.get("jobs") or [])
    print(
        f"  ... {len(parts['ok'])} ok / {len(parts['failed'])} failed / "
        f"{len(parts['running'])} running / {len(parts['queued'])} queued"
        + (f" / {len(parts['no_verdict'])} no-verdict" if parts["no_verdict"] else ""),
        flush=True,
    )
    return run


def wait_for(run_id: str, minutes: float) -> dict[str, Any]:
    """Poll until every job reached a conclusion or the budget expires.

    The run-level status is not the stop condition: a reusable job stuck in
    the queue keeps the whole run "queued" while every real job has long
    concluded (the §8.2 self-hosted congestion), so the job states decide.
    """
    deadline = time.monotonic() + minutes * 60
    while True:
        run = snapshot(run_id)
        parts = classify(run.get("jobs") or [])
        if not parts["running"] and not parts["queued"]:
            return run
        if time.monotonic() >= deadline:
            return run
        time.sleep(POLL_SECONDS)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--ref", default=DEFAULT_REF, help="ref to dispatch on")
    parser.add_argument("--run-id", help="audit this run instead of dispatching")
    parser.add_argument(
        "--wait-minutes", type=float, default=90.0, help="wait budget (default 90)"
    )
    parser.add_argument(
        "--waive-queued",
        action="store_true",
        help="accept still-queued jobs as the AGENTS.md §8.2 environmental class",
    )
    parser.add_argument(
        "--wait",
        action="store_true",
        help="with --run-id: keep polling instead of taking a snapshot",
    )
    parser.add_argument("--json", action="store_true", help="machine-readable result")
    parser.add_argument("--self-test", action="store_true", help="offline fixtures")
    args = parser.parse_args()

    if args.self_test:
        return self_test()

    if args.run_id:
        run_id = str(args.run_id)
        if not args.wait:
            # An audit of an existing run takes one snapshot: a historical
            # queue-stuck reusable job must not stall the check for the whole
            # budget.
            run = snapshot(run_id)
            return report(run, args)
    else:
        dispatched_at = time.time()
        dispatch(args.ref)
        run = None
        for _ in range(20):
            time.sleep(15)
            run = newest_run(args.ref, dispatched_at)
            if run is not None:
                break
        if run is None:
            eprint("error: the dispatched run never appeared on the API")
            return 2
        run_id = str(run.get("databaseId"))

    return report(wait_for(run_id, args.wait_minutes), args)


def report(run: dict[str, Any], args: argparse.Namespace) -> int:
    """Print the verdict for one run and return the exit code."""
    code, parts = verdict(run.get("jobs") or [], waive_queued=args.waive_queued)
    if args.json:
        print(
            json.dumps(
                {
                    "exit": code,
                    "url": run.get("url"),
                    "head": run.get("headSha"),
                    "failed": parts["failed"],
                    "running": parts["running"],
                    "queued": parts["queued"],
                    "no_verdict": parts["no_verdict"],
                    "ok": parts["ok"],
                },
                indent=2,
            )
        )
        return code
    print_table(run)
    if parts["failed"]:
        print("FAILED (code-level, never waivable): " + ", ".join(parts["failed"]))
    if parts["running"]:
        print("STILL RUNNING (no verdict yet, never waivable): " + ", ".join(parts["running"]))
    if parts["no_verdict"]:
        print(
            "NO VERDICT (cancelled, superseded by a newer dispatch, or the runner "
            "never started it -- rerun the gate): " + ", ".join(parts["no_verdict"])
        )
    if parts["queued"]:
        print(
            "STILL QUEUED (AGENTS.md section 8.2 environmental class): "
            + ", ".join(parts["queued"])
        )
    if code == 0:
        print(f"GREEN - tag this exact commit: {run.get('headSha')}")
    elif code == 2:
        print(
            "INCONCLUSIVE - rerun later, or accept the queued jobs with "
            "--waive-queued and record the waiver in the release notes/PR"
        )
    return code


def self_test() -> int:
    """Hermetic fixtures for the classifier and the exit-code mapping."""

    def job(name: str, status: str, conclusion: str | None) -> dict[str, Any]:
        return {"name": name, "status": status, "conclusion": conclusion}

    cases: list[tuple[str, list[dict[str, Any]], bool, int, dict[str, list[str]]]] = [
        (
            "all green",
            [
                job("Rust (windows)", "completed", "success"),
                job("Frontend (ubuntu)", "completed", "success"),
                job("Type escape hatches", "completed", "skipped"),
            ],
            False,
            0,
            {"failed": [], "running": [], "queued": [], "no_verdict": [], "ok": ["Rust (windows)", "Frontend (ubuntu)", "Type escape hatches"]},
        ),
        (
            "code-level failure outranks a queued job",
            [
                job("Rust (windows)", "completed", "failure"),
                job("Type escape hatches", "queued", None),
            ],
            False,
            1,
            {"failed": ["Rust (windows)"], "running": [], "queued": ["Type escape hatches"], "no_verdict": [], "ok": []},
        ),
        (
            "queued job is inconclusive",
            [job("Type escape hatches", "queued", None)],
            False,
            2,
            {"failed": [], "running": [], "queued": ["Type escape hatches"], "no_verdict": [], "ok": []},
        ),
        (
            "queued job waived on record",
            [job("Type escape hatches", "queued", None)],
            True,
            0,
            {"failed": [], "running": [], "queued": ["Type escape hatches"], "no_verdict": [], "ok": []},
        ),
        (
            "a running job is never waivable",
            [job("Rust (windows)", "in_progress", None)],
            True,
            2,
            {"failed": [], "running": ["Rust (windows)"], "queued": [], "no_verdict": [], "ok": []},
        ),
        (
            "a cancelled job is no verdict, not a code failure",
            [
                job("Frontend (ubuntu)", "completed", "cancelled"),
                job("Type escape hatches", "queued", None),
            ],
            True,
            2,
            {
                "failed": [],
                "running": [],
                "queued": ["Type escape hatches"],
                "no_verdict": ["Frontend (ubuntu) (cancelled)"],
                "ok": [],
            },
        ),
        (
            "a timed-out job is still a code-level failure",
            [job("Rust (windows)", "completed", "timed_out")],
            False,
            1,
            {"failed": ["Rust (windows)"], "running": [], "queued": [], "no_verdict": [], "ok": []},
        ),
        (
            "unknown terminal conclusion fails closed",
            [job("Mystery", "completed", "weird")],
            False,
            1,
            {"failed": ["Mystery (weird)"], "running": [], "queued": [], "no_verdict": [], "ok": []},
        ),
    ]
    failures = 0
    for label, jobs, waive, want_code, want_parts in cases:
        code, parts = verdict(jobs, waive_queued=waive)
        if code != want_code or parts != want_parts:
            failures += 1
            eprint(
                f"FAIL {label}: got exit {code} {parts!r}, "
                f"want exit {want_code} {want_parts!r}"
            )
        else:
            print(f"ok   {label}")
    print(f"self-test: {len(cases) - failures}/{len(cases)} passed")
    return 0 if failures == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
