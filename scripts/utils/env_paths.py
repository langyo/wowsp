"""Resolve the machine-local paths repo scripts need, without hard-coding one.

Developer scripts that read from the game install, its replay folder or an
extracted GameParams dump used to carry the maintainer's own absolute path as
a default. That made the file unusable anywhere else and quietly baked a
personal directory layout into a public repository.

Resolution order for every path, most specific first:

  1. the explicit CLI argument;
  2. the process environment (``WOWSP_GAME_PATH`` / ``WOWSP_REPLAY_DIR`` / …);
  3. the repo-root ``.env`` file, which is git-ignored and machine-local;
  4. auto-detection (:func:`scripts.extract._common.find_game_path` — Steam
     ``libraryfolders.vdf``, ``appmanifest_552990.acf`` and the Windows
     uninstall registry);

and when all four miss, :class:`MissingPath` spells out the remedies so the
caller prints one actionable error instead of a traceback.

``.env`` is parsed here with a deliberately minimal reader (``KEY=VALUE``,
``#`` comments, optional surrounding quotes): the repository's scripting
policy keeps helper dependencies to the standard library, and every consumer
only needs plain strings. Detection is NOT reimplemented — it comes from
``scripts/extract/_common.py``, the single maintained copy that already knows
the Lesta rename, the KongZhong/360 publisher strings and the VDF escaping.
"""
from __future__ import annotations

import os
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
ENV_FILE = REPO_ROOT / ".env"

# Keys shared with the app and .env.example.
GAME_PATH_ENV = "WOWSP_GAME_PATH"
REPLAY_DIR_ENV = "WOWSP_REPLAY_DIR"


class MissingPath(RuntimeError):
    """No candidate resolved, with the ways to fix it in the message."""

    def __init__(self, what: str, flag: str, env_key: str | None = None) -> None:
        self.what = what
        self.flag = flag
        self.env_key = env_key
        env_hint = f"set {env_key} (or {env_key}=... in .env)" if env_key else ""
        remedies = " or ".join(
            part
            for part in (
                f"pass {flag}",
                env_hint,
                "place a WoWS install where auto-detection finds it",
            )
            if part
        )
        super().__init__(f"cannot locate {what} — {remedies}")


def load_env_file(path: Path | None = None) -> dict[str, str]:
    """Parse a ``KEY=VALUE`` .env file into a dict (never raises).

    Already-exported variables are deliberately NOT overridden: a one-off
    ``WOWSP_REPLAY_DIR=... python script.py`` outranks the file, which is the
    usual dotenv precedence.
    """
    target = path or ENV_FILE
    values: dict[str, str] = {}
    try:
        text = target.read_text(encoding="utf-8-sig")
    except OSError:
        return values
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        if key and key not in os.environ:
            values[key] = value
    return values


def env_value(key: str | None, env_file: dict[str, str]) -> str | None:
    """The variable's value from the environment, then the parsed .env."""
    if not key:
        return None
    value = os.environ.get(key) or env_file.get(key)
    return value.strip() if value and value.strip() else None


def resolve_dir(
    explicit: str | Path | None,
    *,
    what: str,
    flag: str,
    env_key: str | None = None,
    env_file: dict[str, str] | None = None,
    detect: "Callable[[], Path | None] | None" = None,
) -> Path:
    """Resolve a directory: CLI arg, environment, .env, then ``detect()``."""
    env_file = load_env_file() if env_file is None else env_file

    for candidate in (explicit, env_value(env_key, env_file)):
        if candidate:
            path = Path(candidate).expanduser()
            if path.is_dir():
                return path
            raise MissingPath(f"{what} (not a directory: {path})", flag, env_key)

    detected = detect() if detect else None
    if detected and detected.is_dir():
        return detected

    raise MissingPath(what, flag, env_key)


def resolve_file(
    explicit: str | Path | None,
    *,
    what: str,
    flag: str,
    env_key: str | None = None,
    env_file: dict[str, str] | None = None,
) -> Path:
    """Resolve a file: CLI arg, environment, then .env (no auto-detection)."""
    env_file = load_env_file() if env_file is None else env_file

    for candidate in (explicit, env_value(env_key, env_file)):
        if candidate:
            path = Path(candidate).expanduser()
            if path.is_file():
                return path
            raise MissingPath(f"{what} (not a file: {path})", flag, env_key)

    raise MissingPath(what, flag, env_key)


def game_path_detector() -> "Callable[[], Path | None]":
    """Auto-detection for a WoWS install, delegating to the extract toolkit."""

    def detect() -> Path | None:
        found = _common().find_game_path()
        return Path(found) if found else None

    return detect


def replay_dir_detector() -> "Callable[[], Path | None]":
    """Auto-detection for the replays folder (``<game>/replays``)."""

    def detect() -> Path | None:
        found = _common().find_game_path()
        if not found:
            return None
        replays = Path(found) / "replays"
        return replays if replays.is_dir() else None

    return detect


def _common():
    """Import ``scripts/extract/_common.py`` — the one detection authority.

    It lives in a sibling directory and is written to run as a script, so the
    path insert is what makes the import work from anywhere.
    """
    extract_dir = REPO_ROOT / "scripts" / "extract"
    if str(extract_dir) not in sys.path:
        sys.path.insert(0, str(extract_dir))
    import _common as module  # noqa: PLC0415 — path set up just above

    return module


def die(message: str) -> None:
    """Print one actionable error to stderr and exit non-zero."""
    print(f"error: {message}", file=sys.stderr)
    raise SystemExit(2)
