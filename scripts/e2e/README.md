# scripts/e2e — Playwright e2e suite

## Status: 6 files / 20 cases, wired into CI

The browser layer is no longer empty: deterministic layout-contract cases
drive the real webui through the FastAPI mock backend, and the
`E2E browser (ubuntu)` job in `ci.yml` runs the whole `-m ui` suite on
every dispatched CI run (the repo's workflows are `workflow_dispatch`-only;
the Mod Hub Sync digest lane is the routine trigger, so layout-contract
regressions — the 2026-11-11 settings-floor conflict was one — surface
within hours).

- `test_settings_layout.py` — the desktop settings modal's CONSTANT-band
  frame contract (2026-11-17 user direction, superseding the 2026-11-08
  content-fit hug #1834 and its 2026-11-11 floor #1940): the exercised
  section set sits at hikari's shipped `70vh - 6.5rem` band, switching
  sections never resizes the window (frame height AND frame-minus-shell
  chrome stay constant, including long → short), a WINDOW resize retunes
  the band through WoWSP's desktop body-inner unpin (frame follows the
  shell one-for-one), short sections keep their bounded dead band, long
  ones scroll the pane only, and the rail entries never crush while the
  rail scrolls.
- `test_settings_controls.py` — the shared stats-prefs row contract
  (1440/1024/900/768, both the overlay-content and stats sections: every
  segmented strip keeps all options visible and every control lane stays
  flush right without overlapping its description), the bounded columns
  strip (four-card edge flush, 9rem per-card floor, 768px scroll, drag
  edge auto-scroll to the hidden fifth slot), and the calibration readout
  rows (merged chips clear of the pinned edit lane at 1440 and 768).
- `test_results_layout.py` — the post-battle window's frames.
- `test_chat_layout.py` — the chat frame.
- `test_live_roster.py` — the live roster surfaces (5 cases).
- `test_ui_shell.py` — the shell smoke cases (3).

All cases run against the mock backend only — no game client is ever
involved (AGENTS.md §0).

## Layout

- `conftest.py` — session fixtures: starts the FastAPI mock backend
  (`scripts/mock`) and the Vite dev server on free ports, hands tests a
  Playwright `page` pointed at the dev server.
- `shared.py` — host/timeout constants and the `Method` command-name
  mirror of `packages/webui/src/rpc.ts`.
- `helpers/page_objects/` — page-object package (kept for the cases that
  want declarative accessors).
- Pytest config: `scripts/pyproject.toml` (`testpaths` includes `e2e`,
  `-m ui` marker, `pythonpath = [".", "e2e", "visual"]`).

## Running locally

```sh
just test e2e          # = python -m pytest scripts/e2e -c scripts/pyproject.toml -m ui
```

Needs the `scripts/requirements.txt` deps (pytest, pytest-playwright,
pytest-timeout) and a `playwright install chromium` matching the pin.
First run pays the dev-server boot (~2 min for the whole suite; the
settings file alone ~1 min).
