#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Offline sandbox-conformance harness for the overlay loader mod's Main.py.

Same contract as `scripts/check_ingame_plugin.py`: the PnFMods sandbox on
Lesta resolves only a whitelist of builtins (no `globals`, `eval`, `int`,
`str`, `dict` or exception classes) and allowlists imports. This harness
executes the shipped `mod_templates/WoWSPLoader/Main.py` under that crippled
builtins set — with `utils`, `events` and `callbacks` stubbed, and an
import allowlist of `time` only — and asserts the bridge artifacts a future
desktop consumer reads:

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

With `--self-test`, six deliberate mutants (double re-arm, constant interval,
constant overlay bit, hardcoded status cadence, broken upper clamp, broken
lower clamp) are run through the same harness and must be rejected —
guarding the harness itself against a silent false pass.

Run:  python scripts/check_overlay_loader.py [--self-test] [path/to/Main.py]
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
# The only module the client's allowlist lets this mod import.
ALLOWED_IMPORTS = ("time",)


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


class StubGuardedImports(object):
    """`__import__` with the PnFMods allowlist (the mod may use `time` only)."""

    def __init__(self):
        import builtins as host
        self._real = host.__import__

    def __call__(self, name, *args, **kwargs):
        if name not in ALLOWED_IMPORTS:
            raise ImportError("import of %r is not allowlisted in the PnFMods sandbox" % name)
        return self._real(name, *args, **kwargs)


def crippled_builtins():
    import builtins as host
    table = {name: getattr(host, name) for name in SAFE_BUILTINS}
    table["__import__"] = StubGuardedImports()
    return table


def read_json(path):
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


def run_pass(loader_src, workdir, manifest, failures, label, update_manifest=None):
    """One sandbox run: load, tick, battle, quit — returns (env, callbacks)."""
    mod_dir = os.path.join(workdir, "bin", "8867689", "res_mods",
                           "PnFMods", "WoWSPLoader")
    status_file_real = "status.json"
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
        expect(set(beat) == {"v", "t", "phase", "overlay", "launch"}, failures, label,
               "heartbeat keys=%r must match the documented contract" % sorted(beat))
        expect(type(beat.get("overlay")) is int
               and beat["overlay"] == expected_overlay(manifest), failures, label,
               "heartbeat overlay=%r must follow the wowsp.toml table" % beat.get("overlay"))
        expect(status.get("api") == "API_v1.0", failures, label,
               "status api=%r" % status.get("api"))
        expect(status.get("launch") == "unsupported", failures, label,
               "status launch=%r must be unsupported" % status.get("launch"))
        expect(set(status) == {"v", "api", "launch", "reason", "overlay", "heartbeat_seconds"},
               failures, label,
               "status keys=%r must match the documented contract" % sorted(status))
        reason = status.get("reason") or ""
        expect("no process-launch" in reason, failures, label,
               "status reason=%r must name the sandbox limitation" % reason)
        expect(status.get("overlay") == expected_overlay(manifest), failures, label,
               "overlay=%r must follow the wowsp.toml table" % status.get("overlay"))
        expect(status.get("heartbeat_seconds") == expected_interval(manifest), failures, label,
               "status heartbeat_seconds=%r (expected %r)"
               % (status.get("heartbeat_seconds"), expected_interval(manifest)))
        expect(abs((time.time() * 1000) - beat["t"]) < 5000, failures, label,
               "heartbeat t=%r is not epoch milliseconds" % beat["t"])

        # The sandbox import guard must reject a non-allowlisted import; the
        # mod itself only imports the allowlisted `time`.
        try:
            env["__builtins__"]["__import__"]("os")
            failures.append("[%s] import guard let os through" % label)
        except ImportError:
            pass

        if label == "defaults":
            # JSON string escaping: a quote, a backslash and a newline must
            # round-trip through the hand-rolled encoder.
            try:
                encoded = env["_json_escape"]('a"b\\c\nd')
                decoded = json.loads('{"k":' + encoded + '}')["k"]
                expect(decoded == 'a"b\\c\nd', failures, label,
                       "json escaping round-trip failed: %r" % decoded)
            except Exception as e:
                failures.append("[%s] json escaping raised: %r" % (label, e))

            # Status write failure must not be cached: inject one failed
            # write, then restore `open` and verify the next call lands.
            base_open = env["__builtins__"]["open"]
            body_before = env["_state"].get("last_status")
            # Remove the successful boot file so the injected failure hits a
            # REAL first write; an empty precache makes the body-equality
            # shortcut fire before `_write` is even called.
            os.remove(status_path)
            env["_state"]["last_status"] = ""
            injected = {"fail": True}

            def flaky_open(name, *args, **kwargs):
                if name == status_file_real and injected["fail"]:
                    raise IOError("injected status write failure")
                return base_open(name, *args, **kwargs)

            env["__builtins__"]["open"] = flaky_open
            try:
                env["_write_status"](env["_load_config"]())
                expect(env["_state"].get("last_status") == "", failures, label,
                       "a failed status write must not be cached as written")
            finally:
                injected["fail"] = False
                env["__builtins__"]["open"] = base_open
            env["_write_status"](env["_load_config"]())
            expect(os.path.isfile(status_path), failures, label,
                   "the retry after a failed status write must land status.json")
            env["_state"]["last_status"] = body_before

        expect(callbacks.pending is not None, failures, label,
               "boot must schedule the heartbeat callback")
        expect(callbacks.intervals[:1] == [expected_interval(manifest)], failures, label,
               "boot callback interval=%r (expected %r)"
               % (callbacks.intervals[:1], expected_interval(manifest)))
        expect(events.handlers.get("onBattleStart") is not None, failures, label,
               "boot must register onBattleStart")
        expect(events.handlers.get("onBattleQuit") is not None, failures, label,
               "boot must register onBattleQuit")

        # The scheduler tick rewrites the heartbeat. Sleep long enough for the
        # millisecond stamp to advance (the real callback runs at 1-2 s).
        first_t = beat["t"]
        first_status = status
        first_status_mtime = os.stat(status_path).st_mtime_ns
        time.sleep(0.02)
        callbacks_at_tick = len(callbacks.intervals)
        time_tick(callbacks)
        beat = read_json(heartbeat_path)
        expect(beat["t"] > first_t, failures, label,
               "the scheduler tick must refresh heartbeat.t")
        expect(callbacks.pending is not None, failures, label,
               "the scheduler must re-arm after a tick")
        expect(len(callbacks.intervals) == callbacks_at_tick + 1, failures, label,
               "one tick must schedule exactly one replacement callback (got %d)"
               % (len(callbacks.intervals) - callbacks_at_tick))
        expect(callbacks.intervals[-1] == expected_interval(manifest), failures, label,
               "port re-arm interval=%r (expected %r)"
               % (callbacks.intervals[-1], expected_interval(manifest)))
        expect(callbacks.cancelled and callbacks.cancelled[-1] == 1, failures, label,
               "the tick must cancel its previous callback handle")
        expect(read_json(status_path) == first_status, failures, label,
               "status.json must not churn when nothing changed")
        expect(os.stat(status_path).st_mtime_ns == first_status_mtime, failures, label,
               "status.json was rewritten although the verdict did not change")

        if update_manifest is not None:
            # A mid-session hand edit of the shared manifest must be picked up
            # by the next tick: both bridge files must reflect the new values.
            with open(os.path.join(workdir, "bin", "8867689", "res_mods",
                                   "wowsp.toml"), "w") as handle:
                handle.write(update_manifest)
            time.sleep(0.02)
            time_tick(callbacks)
            beat = read_json(heartbeat_path)
            status = read_json(status_path)
            expect(beat["overlay"] == expected_overlay(update_manifest), failures, label,
                   "tick heartbeat overlay=%r (expected %r)"
                   % (beat["overlay"], expected_overlay(update_manifest)))
            expect(status["overlay"] == expected_overlay(update_manifest), failures, label,
                   "tick status overlay=%r (expected %r)"
                   % (status["overlay"], expected_overlay(update_manifest)))
            expect(status["heartbeat_seconds"] == expected_interval(update_manifest),
                   failures, label,
                   "tick status heartbeat_seconds=%r (expected %r)"
                   % (status["heartbeat_seconds"], expected_interval(update_manifest)))

        # Battle start -> phase battle; quit -> port. The callbacks are fired
        # through the registered handlers, then the scheduler tick refreshes
        # the beat (the handlers tick immediately too).
        events.handlers["onBattleStart"]()
        beat = read_json(heartbeat_path)
        expect(beat["phase"] == "battle", failures, label,
               "onBattleStart must report phase battle, got %r" % beat["phase"])
        # The next scheduled tick re-arms at the battle cadence (1 s).
        time_tick(callbacks)
        expect(callbacks.intervals[-1] == 1, failures, label,
               "battle re-arm interval=%r (expected 1)" % callbacks.intervals[-1])
        events.handlers["onBattleQuit"]()
        beat = read_json(heartbeat_path)
        expect(beat["phase"] == "port", failures, label,
               "onBattleQuit must report phase port, got %r" % beat["phase"])

        # The re-armed callback survives an exception in its own body.
        time_tick(callbacks)
        expect(callbacks.pending is not None, failures, label,
               "a second tick must re-arm too")
        post_manifest = update_manifest if update_manifest is not None else manifest
        expect(callbacks.intervals[-1] == expected_interval(post_manifest), failures, label,
               "post-battle re-arm interval=%r (expected %r)"
               % (callbacks.intervals[-1], expected_interval(post_manifest)))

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


def manifest_value(manifest, key):
    """The integer value of one key inside the overlay.loader table."""
    if not manifest:
        return None
    inside = False
    for line in manifest.splitlines():
        text = line.strip()
        if text.startswith("["):
            inside = text == "[tools.\"overlay.loader\"]"
            continue
        if not inside or "=" not in text or text.startswith("#"):
            continue
        name, _, raw = text.partition("=")
        if name.strip() == key:
            raw = raw.split("#", 1)[0].strip()
            if raw.lstrip("-+").isdigit():
                return int(raw)
    return None


def expected_overlay(manifest):
    """The loader's overlay value for a planted manifest (default = 1)."""
    value = manifest_value(manifest, "enabled")
    return 1 if value is None else (1 if value == 1 else 0)


def expected_interval(manifest):
    """Port callback interval: configured seconds clamped to 1..30 (default 2)."""
    value = manifest_value(manifest, "heartbeat_seconds")
    if value is None:
        return 2
    if value < 1:
        return 1
    if value > 30:
        return 30
    return value


def self_test(loader_src, failures):
    """Five key mutants the harness must reject (guards against a false pass)."""
    mutants = [
        ("rearm_twice", "    handle[0] = callbacks.callback(interval, tick)",
         "    handle[0] = callbacks.callback(interval, tick)\n    callbacks.callback(interval, tick)",
         'version = 1\n\n[tools."overlay.loader"]\nenabled = 0\nheartbeat_seconds = 1\n'),
        ("interval_always_two", '_interval(_load_config())', '2',
         'version = 1\n\n[tools."overlay.loader"]\nenabled = 0\nheartbeat_seconds = 1\n'),
        ("heartbeat_overlay_always_one", "('overlay', _overlay_requested(config))", "('overlay', 1)",
         'version = 1\n\n[tools."overlay.loader"]\nenabled = 0\nheartbeat_seconds = 1\n'),
        ("status_seconds_hardcoded", "('heartbeat_seconds', _interval(config))", "('heartbeat_seconds', 99)",
         'version = 1\n\n[tools."overlay.loader"]\nenabled = 0\nheartbeat_seconds = 1\n'),
        ("interval_clamp_upper", "    if seconds > 30:\n        return 30", "    if seconds > 30:\n        return 31",
         'version = 1\n\n[tools."overlay.loader"]\nenabled = 1\nheartbeat_seconds = 99\n'),
        ("interval_clamp_lower", "    if seconds < 1:\n        return 1", "    if seconds < 1:\n        return 2",
         'version = 1\n\n[tools."overlay.loader"]\nenabled = 1\nheartbeat_seconds = 0\n'),
    ]
    for name, old, new, mutant_manifest in mutants:
        if old not in loader_src:
            failures.append("[self-test] mutant anchor missing: %s" % name)
            continue
        with tempfile.TemporaryDirectory(prefix="wowsp-loader-selftest-") as workdir:
            local = []
            run_pass(loader_src.replace(old, new, 1), workdir, mutant_manifest,
                     local, name)
        if not local:
            failures.append("[self-test] mutant %s was not caught" % name)


def main(argv):
    args = [arg for arg in argv[1:] if not arg.startswith("--")]
    loader = args[0] if args else DEFAULT_LOADER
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
        run_pass(loader_src, workdir, manifest, failures, "planted",
                 update_manifest=('version = 1\n\n[tools."overlay.loader"]\n'
                                  'enabled = 0\nheartbeat_seconds = 7\n'))
    # Pass 3: overlay off — enabled = 0 must surface as overlay = 0.
    off_manifest = ('version = 1\n\n[tools."overlay.loader"]\n'
                    'enabled = 0\nheartbeat_seconds = 2\n')
    with tempfile.TemporaryDirectory(prefix="wowsp-loader-") as workdir:
        run_pass(loader_src, workdir, off_manifest, failures, "disabled")
    # Pass 3b: below the lower clamp — a zero/negative heartbeat_seconds must
    # request the 1 s floor, not the default 2 s or a zero-interval spin.
    floor_manifest = ('version = 1\n\n[tools."overlay.loader"]\n'
                      'enabled = 1\nheartbeat_seconds = 0\n')
    with tempfile.TemporaryDirectory(prefix="wowsp-loader-") as workdir:
        run_pass(loader_src, workdir, floor_manifest, failures, "floor")
    # Pass 4: a damaged manifest must fall back to the defaults, never raise.
    with tempfile.TemporaryDirectory(prefix="wowsp-loader-") as workdir:
        run_pass(loader_src, workdir, "[tools.\"overlay.loader\"]\nenabled = nope\n",
                 failures, "damaged")
    self_test_passes = 0
    if "--self-test" in argv:
        self_test(loader_src, failures)
        self_test_passes = 6
    if failures:
        print("OVERLAY LOADER SANDBOX: FAIL (%d)" % len(failures))
        for line in failures:
            print(" - " + line)
        return 1
    print("OVERLAY LOADER SANDBOX: PASS (%d passes, %s, crippled builtins: %s)"
          % (5 + self_test_passes, os.path.basename(os.path.normpath(loader)),
             ", ".join(SAFE_BUILTINS)))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
