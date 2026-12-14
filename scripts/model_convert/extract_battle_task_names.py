"""Extract operation/scenario battle-task strings from the game's gettext catalogs.

WoWS scenarios (行动 / 剧情) define their primary/secondary task texts in
`bin/<build>/res/texts/<lang>/LC_MESSAGES/global.mo`:

- `IDS_BATTLE_TASK_TEXT_<TASK>` — the task description. `<TASK>` is either
  the task `id` from the replay's BattleLogic task stream
  (`OP_12_WW2_MAIN_TASK_1`) or its `name` (`SECONDARY_TASK_1_ESCORT_IN_TIME`);
  the frontend tries the id first and falls back to the name.
- `IDS_BATTLE_TASK*` (other) — the UI strings (`IDS_BATTLE_TASK_PROGRESS`,
  `IDS_BATTLE_TASK_DONE`, `IDS_BATTLE_TASK_FAIL`, `IDS_BATTLE_TASKS`, …).
- `IDS_SCENARIO_<SCENARIO>` — the scenario display name (e.g. Arctic Convoy).

Produces packages/webui/src/data/battle_task_names.json:

    { "tasks": { "OP_12_WW2_MAIN_TASK_1": { "zh-CN": "…", "en-US": "…", … } },
      "ui": { "IDS_BATTLE_TASK_PROGRESS": { … } },
      "scenarios": { "WW2_OPERATION_1_1011LVL": { … } } }

The task texts are per-battle dynamic (the server picks which secondary
tasks a given operation run fields), so the replay carries the task ids and
this catalog only supplies the localized words. Locales come from the same
LANG_DIRS map the ship/map name extractors use; missing translations are
simply omitted and the frontend falls back to en-US (then to the raw key
suffix as a last resort).
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
sys.path.insert(0, str(SCRIPT_DIR))

from extract_ship_names import (  # noqa: E402
    LANG_DIRS,
    find_game_path,
    latest_bin_dir,
    load_mo,
)

OUT = REPO_ROOT / "packages" / "webui" / "src" / "data" / "battle_task_names.json"
TASK_TEXT_PREFIX = "IDS_BATTLE_TASK_TEXT_"
TASK_PREFIX = "IDS_BATTLE_TASK"
SCENARIO_PREFIX = "IDS_SCENARIO_"


def _locale_slice(catalogs: dict[str, dict[str, str]], key: str) -> dict[str, str]:
    """Localized, non-placeholder values for one gettext key."""
    out: dict[str, str] = {}
    for code, cat in catalogs.items():
        val = cat.get(key, "").strip()
        # Untranslated catalogs echo the key itself or leave the slot empty.
        if val and val != key:
            out[code] = val
    return out


def extract(catalogs: dict[str, dict[str, str]]) -> dict:
    # The union of keys across catalogs: a key missing from one language
    # still contributes its other translations.
    keys: set[str] = set()
    for cat in catalogs.values():
        keys.update(cat.keys())
    tasks: dict[str, dict[str, str]] = {}
    ui: dict[str, dict[str, str]] = {}
    scenarios: dict[str, dict[str, str]] = {}
    for key in sorted(keys):
        if key.startswith(TASK_TEXT_PREFIX):
            suffix = key[len(TASK_TEXT_PREFIX):]
            if not suffix:
                continue
            names = _locale_slice(catalogs, key)
            if names:
                tasks[suffix] = names
        elif key.startswith(TASK_PREFIX):
            names = _locale_slice(catalogs, key)
            if names:
                ui[key] = names
        elif key.startswith(SCENARIO_PREFIX):
            suffix = key[len(SCENARIO_PREFIX):]
            if not suffix:
                continue
            names = _locale_slice(catalogs, key)
            if names:
                scenarios[suffix] = names
    return {"tasks": tasks, "ui": ui, "scenarios": scenarios}


def main() -> int:
    parser = argparse.ArgumentParser(description="Extract battle-task text DB")
    parser.add_argument("--game-dir", default=None, help="game install path")
    parser.add_argument("--out", default=str(OUT), help="output JSON path")
    args = parser.parse_args()

    game = Path(args.game_dir) if args.game_dir else Path(find_game_path() or "")
    if not game.is_dir():
        print("error: game not found", file=sys.stderr)
        return 1
    bin_dir = latest_bin_dir(game)
    if bin_dir is None:
        print(f"error: no bin/<build> dir under {game}", file=sys.stderr)
        return 1
    catalogs: dict[str, dict[str, str]] = {}
    for code, dirname in LANG_DIRS.items():
        mo = bin_dir / "res" / "texts" / dirname / "LC_MESSAGES" / "global.mo"
        if mo.exists():
            catalogs[code] = load_mo(mo)
    if not catalogs:
        print("error: no gettext catalogs found", file=sys.stderr)
        return 1
    print(
        "[battle-task-names] catalogs: "
        + ", ".join(f"{c}({len(v)})" for c, v in catalogs.items())
    )
    db = extract(catalogs)
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(
        json.dumps(db, ensure_ascii=False, separators=(",", ":")), encoding="utf-8",
    )
    print(
        f"[battle-task-names] {len(db['tasks'])} task texts, "
        f"{len(db['ui'])} ui strings, {len(db['scenarios'])} scenario names -> {out} "
        f"({out.stat().st_size // 1024} KB)"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
