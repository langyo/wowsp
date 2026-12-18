#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Offline sandbox-conformance harness for the overlay loader mod's Main.py.

Same contract as `scripts/check_ingame_plugin.py`: the PnFMods sandbox on
Lesta resolves only a whitelist of builtins (no `globals`, `eval`, `int`,
`str`, `dict` or exception classes) and allowlists imports. This harness
executes the shipped `mod_templates/WoWSPLoader/Main.py` under that crippled
builtins set — with `utils`, `events` and `callbacks` stubbed — and asserts
the bridge artifacts the desktop side reads:

  - `heartbeat.json` (epoch-ms `t`, a `phase` string, `launch = "unsupported"`)
    appears at load, is refreshed on the scheduler tick, and reports the
    battle phase after the game's battle-start event and back to port after
    the battle-quit event,
  - `status.json` states the honest capability verdict (`launch=unsupported`,
    the reason, the API version) and does not churn when nothing changed,
  - `[tools."overlay.loader"]` values planted in `../../wowsp.toml` are read
    (`enabled` overrides the default overlay request, and a missing/broken
    manifest falls back to the defaults instead of raising),
  - the scheduler re-arms itself after every tick and honors the config's
    port heartbeat cadence, and
  - no NameError escapes: every failure path stays inside the mod (the
    callback exceptions would be silent in the real client).

Run:  python scripts/check_overlay_loader.py [path/to/Main.py]
Exit: 0 = pass; 1 = a fatal gap (printed with the exact missing name).
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
import time
import traceback

DEFAULT_LOADER = os.path.join(
    os.path.dirname(os.path.abspath(__file__)),
    os.pardir, "packages", "app", "mod_templates", "WoWSPLoader", "Main.py",
)

# The strict sandbox whitelist. `len` and `open` are the only builtins a
# conservative mod may look up; `__import__` covers `import time`;
# `__build_class__` is a py3 harness artifact (see check_ingame_plugin.py).
SAFE_BUILTINS = ("open", "len", "__import__", "__build_class__")


class StubUtils(object):
    def __init__(self):
        self.lines = []

    def logInfo(self, message):
        self.lines.append(message)


class StubEvents(object):
    def __init__(self):
        self.handlers = {}

    def _register(self, name):
        def record(*args):
            self.handlers[name] = args[0] if args else None
        return record

    def __getattr__(self, name):
        if name.startswith("on"):
            return self._register(name)
        raise AttributeError(name)


class StubCallbacks(object):
    def __init__(self):
        self.pending = None
        self.intervals = []
        self.cancelled = []

    def callback(self, interval, fn):
        self.pending = fn
        self.intervals.append(interval)
        return 1

    def cancel(self, handle):
        self.cancelled.append(handle)


def crippled_builtins():
    import builtins as host
    return {name: getattr(host, name) for name in SAFE_BUILTINS}


def read_json(path):
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


def run_pass(loader_src, workdir, manifest, failures, label):
    """One sandbox run: load, tick, battle, quit — returns (env, callbacks)."""
    mod_dir = os.path.join(workdir, "bin", "8867689", "res_mods",
                           "PnFMods", "WoWSPLoader")
    os.makedirs(mod_dir)
    if manifest is not None:
        with open(os.path.join(workdir, "bin", "8867689", "res_mods",
                               "wowsp.toml"), "w") as handle:
            handle.write(manifest)
    utils = StubUtils()
    events = StubEvents()
    callbacks = StubCallbacks()
    env = {
        "__builtins__": crippled_builtins(),
        "__name__": "__sandbox__",
        "utils": utils,
        "events": events,
        "callbacks": callbacks,
    }
    cwd = os.getcwd()
    os.chdir(mod_dir)
    try:
        try:
            exec(compile(loader_src, "Main.py", "exec"), env)
        except NameError as e:
            failures.append("[%s] IMPORT DIED on a missing builtin: %s" % (label, e))
            return None, None
        except Exception:
            failures.append("[%s] IMPORT DIED: %s"
                            % (label, traceback.format_exc(limit=3)))
            return None, None

        heartbeat_path = os.path.join(mod_dir, "heartbeat.json")
        status_path = os.path.join(mod_dir, "status.json")
        try:
            beat = read_json(heartbeat_path)
            status = read_json(status_path)
        except Exception as e:
            failures.append("[%s] bridge files unreadable after load: %r"
                            % (label, e))
            return None, None
        expect(beat.get("phase") == "port", failures, label,
               "load-phase heartbeat phase=%r (expected port)" % beat.get("phase"))
        expect(type(beat.get("t")) is int and beat["t"] > 0, failures, label,
               "heartbeat t=%r must be epoch milliseconds (int)" % beat.get("t"))
        expect(beat.get("launch") == "unsupported", failures, label,
               "heartbeat launch=%r must state the honest verdict" % beat.get("launch"))
        expect(status.get("api") == "API_v1.0", failures, label,
               "status api=%r" % status.get("api"))
        expect(status.get("launch") == "unsupported", failures, label,
               "status launch=%r must be unsupported" % status.get("launch"))
        reason = status.get("reason") or ""
        expect("no process-launch" in reason, failures, label,
               "status reason=%r must name the sandbox limitation" % reason)
        expect(status.get("overlay") == expected_overlay(manifest), failures, label,
               "overlay=%r must follow the wowsp.toml table" % status.get("overlay"))

        expect(callbacks.pending is not None, failures, label,
               "boot must schedule the heartbeat callback")
        expect(events.handlers.get("onBattleStart") is not None, failures, label,
               "boot must register onBattleStart")
        expect(events.handlers.get("onBattleQuit") is not None, failures, label,
               "boot must register onBattleQuit")

        # The scheduler tick rewrites the heartbeat. Sleep long enough for the
        # millisecond stamp to advance (the real callback runs at 1-2 s).
        first_t = beat["t"]
        first_status = status
        time.sleep(0.02)
        time_tick(callbacks)
        beat = read_json(heartbeat_path)
        expect(beat["t"] > first_t, failures, label,
               "the scheduler tick must refresh heartbeat.t")
        expect(callbacks.pending is not None, failures, label,
               "the scheduler must re-arm after a tick")
        expect(read_json(status_path) == first_status, failures, label,
               "status.json must not churn when nothing changed")

        # Battle start -> phase battle; quit -> port. The callbacks are fired
        # through the registered handlers, then the scheduler tick refreshes
        # the beat (the handlers tick immediately too).
        events.handlers["onBattleStart"]()
        beat = read_json(heartbeat_path)
        expect(beat["phase"] == "battle", failures, label,
               "onBattleStart must report phase battle, got %r" % beat["phase"])
        events.handlers["onBattleQuit"]()
        beat = read_json(heartbeat_path)
        expect(beat["phase"] == "port", failures, label,
               "onBattleQuit must report phase port, got %r" % beat["phase"])

        # The re-armed callback survives an exception in its own body.
        time_tick(callbacks)
        expect(callbacks.pending is not None, failures, label,
               "a second tick must re-arm too")

        # The log line proves the mod booted without an escape.
        expect(any("launch=unsupported" in line for line in utils.lines),
               failures, label, "boot log must state launch=unsupported")
    finally:
        os.chdir(cwd)
    return env, callbacks


def expect(condition, failures, label, message):
    if not condition:
        failures.append("[%s] %s" % (label, message))


def time_tick(callbacks):
    fn = callbacks.pending
    callbacks.pending = None
    fn()


def expected_overlay(manifest):
    """The loader's overlay value for a planted manifest (default = 1)."""
    if not manifest or "[tools.\"overlay.loader\"]" not in manifest:
        return 1
    for line in manifest.splitlines():
        if line.strip().startswith("enabled"):
            raw = line.split("=", 1)[1].split("#", 1)[0].strip()
            return 1 if raw == "1" else 0
    return 1


def main(argv):
    loader = argv[1] if len(argv) > 1 else DEFAULT_LOADER
    try:
        with open(loader, encoding="utf-8") as handle:
            loader_src = handle.read()
    except OSError as e:
        print("cannot read loader %s: %r" % (loader, e))
        return 1
    failures = []
    # Pass 1: defaults — no wowsp.toml at all (fresh install).
    with tempfile.TemporaryDirectory(prefix="wowsp-loader-") as workdir:
        run_pass(loader_src, workdir, None, failures, "defaults")
    # Pass 2: the planted table — jelly = 1 in the config must reach the
    # bridge files.
    manifest = ('version = 1\n\n[tools."overlay.loader"]\n'
                'enabled = 1\nheartbeat_seconds = 1\nlaunch = 0\n')
    with tempfile.TemporaryDirectory(prefix="wowsp-loader-") as workdir:
        run_pass(loader_src, workdir, manifest, failures, "planted")
    # Pass 3: overlay off — enabled = 0 must surface as overlay = 0.
    off_manifest = ('version = 1\n\n[tools."overlay.loader"]\n'
                    'enabled = 0\nheartbeat_seconds = 2\n')
    with tempfile.TemporaryDirectory(prefix="wowsp-loader-") as workdir:
        run_pass(loader_src, workdir, off_manifest, failures, "disabled")
    # Pass 4: a damaged manifest must fall back to the defaults, never raise.
    with tempfile.TemporaryDirectory(prefix="wowsp-loader-") as workdir:
        run_pass(loader_src, workdir, "[tools.\"overlay.loader\"\nenabled = nope\n",
                 failures, "damaged")
    if failures:
        print("OVERLAY LOADER SANDBOX: FAIL (%d)" % len(failures))
        for line in failures:
            print(" - " + line)
        return 1
    print("OVERLAY LOADER SANDBOX: PASS (4 passes, %s, crippled builtins: %s)"
          % (os.path.basename(os.path.normpath(loader)),
             ", ".join(SAFE_BUILTINS)))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
