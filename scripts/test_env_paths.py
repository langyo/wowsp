"""Tests for `scripts/utils/env_paths.py` (the no-hard-coded-path resolver).

The module is the one place that turns "where is the game / its replays" into
a path: CLI argument, then environment, then the git-ignored repo-root .env,
then auto-detection. These tests pin the precedence order and the .env parser
contract, because a regression here silently reintroduces machine-specific
paths into the tree — the exact defect the module exists to prevent.

Run standalone (not part of the visual/e2e suites):

    python -m pytest scripts/test_env_paths.py -q
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent / "utils"))
import env_paths  # noqa: E402  (scripts/utils is not a package)


# ── .env parsing ─────────────────────────────────────────────────────────


def test_load_env_file_parses_comments_crlf_and_quotes(tmp_path: Path) -> None:
    env = tmp_path / ".env"
    env.write_bytes(
        b"# a comment\r\n"
        b"\r\n"
        b"WOWSP_REPLAY_DIR=C:/Games/WoWS/replays\r\n"
        b'WOWSP_GAME_PATH="C:/Games/WoWS"\r\n'
        b"QUOTED='C:/a spaced path/x'\r\n"
        b"EMPTY=\r\n"
        b"NOT_A_PAIR\r\n"
    )
    parsed = env_paths.load_env_file(env)

    assert parsed["WOWSP_REPLAY_DIR"] == "C:/Games/WoWS/replays"
    assert parsed["WOWSP_GAME_PATH"] == "C:/Games/WoWS"
    assert parsed["QUOTED"] == "C:/a spaced path/x"
    assert parsed["EMPTY"] == ""
    assert "NOT_A_PAIR" not in parsed


def test_load_env_file_missing_file_is_empty(tmp_path: Path) -> None:
    assert env_paths.load_env_file(tmp_path / "absent.env") == {}


def test_environment_outranks_env_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    env = tmp_path / ".env"
    env.write_text(f"{env_paths.REPLAY_DIR_ENV}=C:/from-file\n", encoding="utf-8")
    parsed = env_paths.load_env_file(env)

    monkeypatch.setenv(env_paths.REPLAY_DIR_ENV, "C:/from-env")
    assert env_paths.env_value(env_paths.REPLAY_DIR_ENV, parsed) == "C:/from-env"

    monkeypatch.delenv(env_paths.REPLAY_DIR_ENV)
    assert env_paths.env_value(env_paths.REPLAY_DIR_ENV, parsed) == "C:/from-file"


def test_env_value_ignores_blank_values() -> None:
    assert env_paths.env_value("WOWSP_REPLAY_DIR", {"WOWSP_REPLAY_DIR": "   "}) is None
    assert env_paths.env_value(None, {}) is None


# ── resolution precedence ────────────────────────────────────────────────


def test_cli_argument_outranks_env_and_file(tmp_path: Path) -> None:
    target = tmp_path / "replays"
    target.mkdir()

    resolved = env_paths.resolve_dir(
        target,
        what="the replays folder",
        flag="--dir",
        env_key=env_paths.REPLAY_DIR_ENV,
        env_file={env_paths.REPLAY_DIR_ENV: str(tmp_path / "nope")},
    )

    assert resolved == target


def test_env_file_is_used_when_no_cli_argument(tmp_path: Path) -> None:
    target = tmp_path / "replays"
    target.mkdir()

    resolved = env_paths.resolve_dir(
        None,
        what="the replays folder",
        flag="--dir",
        env_key=env_paths.REPLAY_DIR_ENV,
        env_file={env_paths.REPLAY_DIR_ENV: str(target)},
    )

    assert resolved == target


def test_detector_runs_only_after_cli_and_env(tmp_path: Path) -> None:
    detected = tmp_path / "detected"
    detected.mkdir()
    calls = []

    def detect() -> Path:
        calls.append(1)
        return detected

    resolved = env_paths.resolve_dir(
        None, what="the replays folder", flag="--dir", env_key=None,
        env_file={}, detect=detect,
    )

    assert resolved == detected
    assert calls == [1]

    # A CLI argument short-circuits detection entirely.
    explicit = tmp_path / "explicit"
    explicit.mkdir()
    calls.clear()
    env_paths.resolve_dir(
        explicit, what="the replays folder", flag="--dir", env_key=None,
        env_file={}, detect=detect,
    )
    assert calls == []


def test_explicit_non_directory_raises_instead_of_falling_through(tmp_path: Path) -> None:
    """A typo'd --dir must fail loudly, not silently auto-detect elsewhere."""
    with pytest.raises(env_paths.MissingPath) as excinfo:
        env_paths.resolve_dir(
            tmp_path / "typo",
            what="the replays folder",
            flag="--dir",
            env_key=env_paths.REPLAY_DIR_ENV,
            env_file={},
            detect=lambda: tmp_path,  # a detector that WOULD succeed
        )

    message = str(excinfo.value)
    assert "--dir" in message
    assert env_paths.REPLAY_DIR_ENV in message


def test_missing_path_message_names_every_remedy() -> None:
    exc = env_paths.MissingPath("the replays folder", "--dir", env_paths.REPLAY_DIR_ENV)
    message = str(exc)

    assert "--dir" in message
    assert env_paths.REPLAY_DIR_ENV in message
    assert ".env" in message
    assert "auto-detection" in message


def test_resolve_file_accepts_a_real_file_and_rejects_a_directory(tmp_path: Path) -> None:
    real = tmp_path / "GameParams.json"
    real.write_text("{}", encoding="utf-8")

    resolved = env_paths.resolve_file(
        real, what="GameParams.json", flag="--gameparams", env_file={}
    )
    assert resolved == real

    with pytest.raises(env_paths.MissingPath):
        env_paths.resolve_file(
            tmp_path, what="GameParams.json", flag="--gameparams", env_file={}
        )
